// Independent tests for Fix A: clear unsupported-image errors (rules A1 to A5).
// Uses the real openai SDK over a local HTTP stand-in server (no network, no keys).
const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const vm = require('node:vm');
const Module = require('node:module');

const RealOpenAI = require('openai');
let activeLocalBaseUrl = null;
const originalModuleLoad = Module._load;

// Keep 100% of the real openai SDK (serialization, HTTP, SSE, APIError parsing),
// only redirecting baseURL to our local 127.0.0.1 stand-in server.
Module._load = function loadWithLocalOpenAI(request, parent, isMain) {
  if (request === 'openai') {
    return class LocalOpenAI extends RealOpenAI {
      constructor(opts = {}) {
        if (!activeLocalBaseUrl) {
          throw new Error('Blocked outbound OpenAI client creation outside local stand-in server');
        }
        const origBase = opts.baseURL || 'https://api.openai.com/v1';
        const parsed = new URL(origBase);
        const redirectedBase = `${activeLocalBaseUrl}${parsed.pathname}`;
        super({ ...opts, baseURL: redirectedBase, maxRetries: 0 });
      }
    };
  }
  return originalModuleLoad.call(this, request, parent, isMain);
};

test.after(() => {
  Module._load = originalModuleLoad;
});

const {
  createLLM,
  formatProviderErrorMessage,
  isUnsupportedImageError,
  groqAcceptsImages,
  modelAcceptsImages,
  unsupportedImageMessage
} = require('../src/llm');
const { createSlideStore, buildSlideSystem, buildSlideUser } = require('../src/slides');
const { giveUpTimer } = require('../src/give-up');
const { readSource, fnFrom } = require('./source-text');

const SEED = 20261223;

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

function randomText(rng, label) {
  const prompts = [
    'What is on this slide?',
    'Summarize the key metrics and table values.',
    'Explain the algorithm shown here in 3 bullet points.',
    'Line 1: check error code 500\nLine 2: suggest next step.',
    'How should I answer this question concisely?'
  ];
  const suffix = Math.floor(rng() * 100000).toString(36);
  return `${pick(rng, prompts)} [${label}-${suffix}]`;
}

function randomImageDataUrl(rng) {
  const mime = pick(rng, ['image/jpeg', 'image/png', 'image/webp']);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const len = 16 + Math.floor(rng() * 24) * 4;
  let b64 = '';
  for (let i = 0; i < len; i++) b64 += alphabet[Math.floor(rng() * alphabet.length)];
  return `data:${mime};base64,${b64}`;
}

function randomTurns(rng, finalUserText) {
  const count = Math.floor(rng() * 3); // 0..2 prior turn pairs
  const turns = [];
  for (let i = 0; i < count; i++) {
    turns.push({ role: 'user', text: `Prior question ${i}: ${randomText(rng, 'prev-u')}` });
    turns.push({ role: 'assistant', text: `Prior answer ${i}: ok.` });
  }
  turns.push({ role: 'user', text: finalUserText });
  return turns;
}

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const okSseFrames = (text = 'ok') => [
  sse({ id: 'cmpl-test', object: 'chat.completion.chunk', created: 0, model: 'test', choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }),
  sse({ id: 'cmpl-test', object: 'chat.completion.chunk', created: 0, model: 'test', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
  'data: [DONE]\n\n'
];

// Local HTTP stand-in server behind the real openai SDK.
// Redirects outbound fetch calls to 127.0.0.1 so zero real network traffic can leave.
async function withLocalServer(handler, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', async () => {
      let body = null;
      try { body = JSON.parse(raw || '{}'); } catch { body = raw; }
      const entry = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(entry);
      await handler(entry, res);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  const baseUrl = `${origin}/v1`;
  const origFetch = globalThis.fetch;
  activeLocalBaseUrl = origin;

  globalThis.fetch = function redirectedFetch(input, init) {
    const rawUrl = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url);
    const target = new URL(rawUrl);
    if (target.hostname !== '127.0.0.1' && target.hostname !== 'localhost') {
      throw new Error(`Blocked real network fetch to ${rawUrl}`);
    }
    return origFetch(input, init);
  };

  try {
    return await fn({ baseUrl, port, requests });
  } finally {
    activeLocalBaseUrl = null;
    globalThis.fetch = origFetch;
    server.closeAllConnections && server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function sendOkSse(_req, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const frame of okSseFrames('ok')) res.write(frame);
  res.end();
}

function makeSettings(provider, model, { smart = false, baseUrl = '' } = {}) {
  const apiKeys = {
    groq: 'test-groq-key',
    minimax: 'test-minimax-key',
    openai: 'test-openai-key',
    custom: 'test-custom-key'
  };
  return {
    provider,
    smart,
    baseUrl: provider === 'custom' ? baseUrl : '',
    minimaxRegion: 'global_en',
    apiKeys,
    models: {
      [provider]: { fast: model, smart: model }
    }
  };
}

const TEXT_ONLY_MODELS = [
  {
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    visionCandidates: ['qwen/qwen3.8-27b']
  },
  {
    provider: 'groq',
    model: 'openai/gpt-oss-120b',
    visionCandidates: ['qwen/qwen3.8-27b']
  },
  {
    provider: 'minimax',
    model: 'MiniMax-M2.7',
    visionCandidates: ['MiniMax-M3']
  },
  {
    provider: 'openai',
    model: 'o3-mini',
    visionCandidates: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'o4-mini', 'gpt-5']
  },
  {
    provider: 'openai',
    model: 'gpt-3.5-turbo',
    visionCandidates: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'o4-mini', 'gpt-5']
  }
];

const VISION_MODELS = [
  { provider: 'groq', model: 'qwen/qwen3.8-27b' },
  { provider: 'groq', model: 'meta-llama/llama-4-scout-17b-16e-instruct' },
  { provider: 'groq', model: 'meta-llama/llama-4-maverick-17b-128e-instruct' },
  { provider: 'minimax', model: 'MiniMax-M3' },
  { provider: 'openai', model: 'gpt-4o' },
  { provider: 'openai', model: 'gpt-4o-mini' }
];

// ---- A1: text-only models with a picture ------------------------------------

test('A1: a request that needs its picture stops before any request, with the clear error (seeded generator)', async () => {
  const rng = makeRng(SEED + 1);
  await withLocalServer(sendOkSse, async ({ requests }) => {
    for (const [i, { provider, model, visionCandidates }] of [...TEXT_ONLY_MODELS, ...TEXT_ONLY_MODELS].entries()) {
      const llm = createLLM(makeSettings(provider, model, { smart: rng() < 0.5 }));
      let told = 0;
      const caught = await llm.stream({
        system: 'Be concise.',
        turns: randomTurns(rng, randomText(rng, `a1-${i}`)),
        imageDataUrl: randomImageDataUrl(rng),
        needsPicture: true,
        onPictureDropped: () => told++,
        onToken: () => {}
      }).then(() => null, (e) => e);
      assert.ok(caught instanceof Error, `${provider}/${model} did not throw`);
      assert.equal(caught.unsupportedImage, true);
      assert.ok(caught.message.includes(model), `must name the model, got: ${caught.message}`);
      const other = visionCandidates.find((v) => caught.message.includes(v));
      assert.ok(other, `must name a model that sees pictures, got: ${caught.message}`);
      assert.equal(modelAcceptsImages(provider, other), true);
      assert.equal(told, 0);
    }
    assert.equal(requests.length, 0);
  });
});

test('A1: a typed question gets its answer without the picture, and the person is told once (seeded generator)', async () => {
  const rng = makeRng(SEED + 11);
  await withLocalServer(sendOkSse, async ({ requests }) => {
    for (const [i, { provider, model, visionCandidates }] of [...TEXT_ONLY_MODELS, ...TEXT_ONLY_MODELS].entries()) {
      const userText = randomText(rng, `a1-typed-${i}`);
      const before = requests.length;
      const told = [];
      const llm = createLLM(makeSettings(provider, model, { smart: rng() < 0.5 }));
      const answer = await llm.stream({
        system: 'Be concise.',
        turns: randomTurns(rng, userText),
        imageDataUrl: randomImageDataUrl(rng),
        onPictureDropped: ({ message }) => told.push(message),
        onToken: () => {}
      });
      assert.equal(answer, 'ok', `${provider}/${model} must answer`);
      assert.equal(requests.length - before, 1);
      const { messages } = requests[requests.length - 1].body;
      assert.ok(messages.every((m) => typeof m.content === 'string'), 'no picture part goes out');
      assert.equal(messages[messages.length - 1].content, userText);
      assert.match(messages[0].content, /^Be concise\.[^]*no picture of the screen/, 'the model knows that it has no picture');
      assert.equal(told.length, 1);
      assert.ok(told[0].includes(model) && visionCandidates.some((v) => told[0].includes(v)), told[0]);
    }
  });
});

test('A1: exported modelAcceptsImages, groqAcceptsImages, and unsupportedImageMessage classify all listed models', () => {
  for (const { provider, model, visionCandidates } of TEXT_ONLY_MODELS) {
    assert.equal(modelAcceptsImages(provider, model), false, `${provider}/${model} must not accept images`);
    if (provider === 'groq') assert.equal(groqAcceptsImages(model), false);
    const msg = unsupportedImageMessage(provider, model);
    assert.ok(msg.includes(model), `unsupportedImageMessage(${provider}, ${model}) must name ${model}`);
    assert.ok(
      visionCandidates.some((v) => msg.includes(v)),
      `unsupportedImageMessage(${provider}, ${model}) must name a vision model, got: ${msg}`
    );
  }
  for (const { provider, model } of VISION_MODELS) {
    assert.equal(modelAcceptsImages(provider, model), true, `${provider}/${model} must accept images`);
    if (provider === 'groq') assert.equal(groqAcceptsImages(model), true);
  }
});

// ---- A2: text-only models without a picture -> 1 request, string content ----

test('A2: every text-only model without a picture sends 1 request with string messages[].content (seeded generator)', async () => {
  const rng = makeRng(SEED + 2);
  const cases = [];
  for (const spec of TEXT_ONLY_MODELS) {
    for (let i = 0; i < 4; i++) cases.push(spec);
  }
  for (let i = 0; i < 10; i++) cases.push(pick(rng, TEXT_ONLY_MODELS));

  await withLocalServer(sendOkSse, async ({ requests }) => {
    for (let i = 0; i < cases.length; i++) {
      const { provider, model } = cases[i];
      const smart = rng() < 0.5;
      const system = rng() < 0.7 ? `System rule ${i}` : '';
      const userText = randomText(rng, `a2-${i}`);
      const turns = randomTurns(rng, userText);
      const noImageVariant = pick(rng, [undefined, null, '']);
      const beforeCount = requests.length;

      const llm = createLLM(makeSettings(provider, model, { smart }));
      const params = { system, turns, onToken: () => {} };
      if (noImageVariant !== undefined) params.imageDataUrl = noImageVariant;
      const answer = await llm.stream(params);

      assert.equal(answer, 'ok');
      assert.equal(requests.length - beforeCount, 1, `${provider}/${model} must make exactly 1 request`);
      const req = requests[requests.length - 1];
      assert.equal(req.body.model, model);
      assert.ok(Array.isArray(req.body.messages) && req.body.messages.length >= 1, 'messages must be a non-empty array');
      for (let m = 0; m < req.body.messages.length; m++) {
        assert.equal(
          typeof req.body.messages[m].content,
          'string',
          `A2 violated: ${provider}/${model} messages[${m}].content is ${typeof req.body.messages[m].content}, expected string`
        );
      }
      const lastUser = [...req.body.messages].reverse().find((m) => m.role === 'user');
      assert.ok(lastUser && lastUser.content === userText, 'last user message content must match question text');
    }
  });
});

// ---- A3: vision models with a picture -> 1 request, text & image unchanged --

test('A3: every vision model with a picture sends 1 request with text and picture unchanged (seeded generator)', async () => {
  const rng = makeRng(SEED + 3);
  const cases = [];
  for (const spec of VISION_MODELS) {
    for (let i = 0; i < 4; i++) cases.push(spec);
  }
  for (let i = 0; i < 10; i++) cases.push(pick(rng, VISION_MODELS));

  await withLocalServer(sendOkSse, async ({ requests }) => {
    for (let i = 0; i < cases.length; i++) {
      const { provider, model } = cases[i];
      const smart = rng() < 0.5;
      const system = rng() < 0.7 ? `Vision system ${i}` : '';
      const userText = randomText(rng, `a3-${i}`);
      const turns = randomTurns(rng, userText);
      const imageDataUrl = randomImageDataUrl(rng);
      const beforeCount = requests.length;

      const llm = createLLM(makeSettings(provider, model, { smart }));
      const answer = await llm.stream({ system, turns, imageDataUrl, onToken: () => {} });

      assert.equal(answer, 'ok');
      assert.equal(requests.length - beforeCount, 1, `${provider}/${model} must make exactly 1 request`);
      const req = requests[requests.length - 1];
      assert.equal(req.body.model, model);

      const lastUser = [...req.body.messages].reverse().find((m) => m.role === 'user');
      assert.ok(lastUser, 'must include a user message');
      assert.ok(Array.isArray(lastUser.content), `${provider}/${model} user content with image must be multipart array`);

      const textPart = lastUser.content.find((p) => p && p.type === 'text');
      const imgPart = lastUser.content.find((p) => p && p.type === 'image_url');
      assert.ok(textPart, `${provider}/${model} user content missing text part`);
      assert.ok(imgPart && imgPart.image_url, `${provider}/${model} user content missing image_url part`);
      assert.equal(textPart.text, userText, `${provider}/${model} user text must be unchanged`);
      assert.equal(imgPart.image_url.url, imageDataUrl, `${provider}/${model} image data URL must be unchanged`);

      // All non-final messages remain plain strings.
      const lastUserIdx = req.body.messages.lastIndexOf(lastUser);
      for (let m = 0; m < req.body.messages.length; m++) {
        if (m === lastUserIdx) continue;
        assert.equal(typeof req.body.messages[m].content, 'string', `non-image messages[${m}].content must stay string`);
      }
    }
  });
});

// ---- A4: 400/422 unknown/custom model error mapping & passthrough -----------

const UNKNOWN_MODEL_CASES = [
  { provider: 'custom', model: 'my-local-text-7b' },
  { provider: 'custom', model: 'acme/text-only-v2' },
  { provider: 'openai', model: 'ft:custom-text-model-2026' },
  { provider: 'minimax', model: 'MiniMax-Custom-Text-9' }
];

const CONTENT_STRING_OR_UNSUP_BODIES = [
  { error: { message: "'messages.1.content' : value must be a string", type: 'invalid_request_error' } },
  { error: { message: "Invalid type for 'messages[1].content': expected a string, got an array instead.", type: 'invalid_request_error' } },
  { error: { message: 'messages.1.content must be a string', type: 'invalid_request_error' } },
  { error: { message: 'Image input is not supported for this model.', type: 'invalid_request_error' } },
  { error: { message: 'Invalid request: vision / image_url content is not supported by this model.', type: 'invalid_request_error' } }
];

const DOES_NOT_SUPPORT_IMAGE_BODIES = [
  { error: { message: 'This model does not support image inputs.', type: 'invalid_request_error' } },
  { error: { message: 'Model does not support image input.', type: 'invalid_request_error' } }
];

const OTHER_400_BODIES = [
  { error: { message: 'Image is too large: maximum allowed image size is 20MB.', type: 'invalid_request_error' } },
  { error: { message: 'Could not decode image: corrupted JPEG payload.', type: 'invalid_request_error' } },
  { error: { message: 'This model maximum context length is 8192 tokens. However, your messages resulted in 9100 tokens.', type: 'invalid_request_error' } },
  { error: { message: 'Invalid parameter temperature: must be between 0 and 2.', type: 'invalid_request_error' } }
];

test('A4: 400 and 422 does-not-support-image responses from unknown or custom models become the clear error when the request needs its picture (seeded generator)', async () => {
  const rng = makeRng(SEED + 40);
  let nextStatus = 400;
  let nextBody = DOES_NOT_SUPPORT_IMAGE_BODIES[0];

  await withLocalServer((_req, res) => {
    res.writeHead(nextStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify(nextBody));
  }, async ({ baseUrl, requests }) => {
    const trials = 16;
    for (let i = 0; i < trials; i++) {
      const { provider, model } = UNKNOWN_MODEL_CASES[i % UNKNOWN_MODEL_CASES.length];
      nextStatus = i % 2 === 0 ? 400 : 422;
      nextBody = DOES_NOT_SUPPORT_IMAGE_BODIES[i % DOES_NOT_SUPPORT_IMAGE_BODIES.length];
      const smart = rng() < 0.5;
      const userText = randomText(rng, `a4-dns-${i}`);
      const imageDataUrl = randomImageDataUrl(rng);
      const beforeCount = requests.length;

      const llm = createLLM(makeSettings(provider, model, { smart, baseUrl }));
      let caught = null;
      try {
        await llm.stream({
          system: 'Be concise.',
          turns: randomTurns(rng, userText),
          imageDataUrl,
          needsPicture: true,
          onToken: () => {}
        });
      } catch (err) {
        caught = err;
      }

      assert.equal(requests.length - beforeCount, 1, `A4: ${provider}/${model} must send 1 request before receiving ${nextStatus}`);
      assert.ok(caught instanceof Error, `A4: ${provider}/${model} (${nextStatus}) must throw`);
      assert.equal(
        caught.unsupportedImage,
        true,
        `A4 violated: ${provider}/${model} (${nextStatus}) "${nextBody.error.message}" must set unsupportedImage === true, got msg: ${caught.message}`
      );
      assert.ok(
        caught.message.includes(model),
        `A4 violated: clear error must name requested model "${model}", got: ${caught.message}`
      );
      assert.doesNotMatch(caught.message, /"invalid_request_error"/, 'clear error must not leak raw provider JSON');
      assert.equal(caught.message, unsupportedImageMessage(provider, model));
    }
  });
});

test('A4: 400 and 422 content-must-be-a-string and image-not-supported responses become the clear error when the request needs its picture (seeded generator)', async () => {
  const rng = makeRng(SEED + 4);
  let nextStatus = 400;
  let nextBody = CONTENT_STRING_OR_UNSUP_BODIES[0];

  await withLocalServer((_req, res) => {
    res.writeHead(nextStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify(nextBody));
  }, async ({ baseUrl, requests }) => {
    const trials = 20;
    for (let i = 0; i < trials; i++) {
      const { provider, model } = UNKNOWN_MODEL_CASES[i % UNKNOWN_MODEL_CASES.length];
      nextStatus = i % 2 === 0 ? 400 : 422;
      nextBody = CONTENT_STRING_OR_UNSUP_BODIES[i % CONTENT_STRING_OR_UNSUP_BODIES.length];
      const smart = rng() < 0.5;
      const userText = randomText(rng, `a4-unsup-${i}`);
      const imageDataUrl = randomImageDataUrl(rng);
      const beforeCount = requests.length;

      const llm = createLLM(makeSettings(provider, model, { smart, baseUrl }));
      let caught = null;
      try {
        await llm.stream({
          system: 'Be concise.',
          turns: randomTurns(rng, userText),
          imageDataUrl,
          needsPicture: true,
          onToken: () => {}
        });
      } catch (err) {
        caught = err;
      }

      assert.equal(requests.length - beforeCount, 1, `A4: ${provider}/${model} must send 1 request before receiving ${nextStatus}`);
      assert.ok(caught instanceof Error, `A4: ${provider}/${model} (${nextStatus}) must throw`);
      assert.equal(
        caught.unsupportedImage,
        true,
        `A4 violated: ${provider}/${model} (${nextStatus}) "${nextBody.error.message}" must set unsupportedImage === true, got msg: ${caught.message}`
      );
      assert.ok(
        caught.message.includes(model),
        `A4 violated: clear error must name requested model "${model}", got: ${caught.message}`
      );
      assert.doesNotMatch(caught.message, /"invalid_request_error"/, 'clear error must not leak raw provider JSON');
      assert.equal(caught.message, unsupportedImageMessage(provider, model));
    }
  });
});

test('A4: a typed question to an unknown model that refuses the picture is asked once more without it', async () => {
  const rng = makeRng(SEED + 43);
  const bodies = [...CONTENT_STRING_OR_UNSUP_BODIES, ...DOES_NOT_SUPPORT_IMAGE_BODIES];
  let refusal = bodies[0];
  await withLocalServer((entry, res) => {
    if (entry.body.messages.every((m) => typeof m.content === 'string')) return sendOkSse(entry, res);
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify(refusal));
  }, async ({ baseUrl, requests }) => {
    for (let i = 0; i < bodies.length; i++) {
      refusal = bodies[i];
      const { provider, model } = UNKNOWN_MODEL_CASES[i % UNKNOWN_MODEL_CASES.length];
      const before = requests.length;
      const told = [];
      const answer = await createLLM(makeSettings(provider, model, { baseUrl })).stream({
        system: 'Be concise.',
        turns: randomTurns(rng, randomText(rng, `a4-again-${i}`)),
        imageDataUrl: randomImageDataUrl(rng),
        onPictureDropped: ({ message }) => told.push(message),
        onToken: () => {}
      });
      assert.equal(answer, 'ok', refusal.error.message);
      assert.equal(requests.length - before, 2, 'asked once more, never in a loop');
      assert.equal(told.length, 1);
      assert.ok(told[0].includes(model), told[0]);
    }
  });
});

test('A4: every other 400 (such as image too large) stays as it was and is not misclassified (seeded generator)', async () => {
  const rng = makeRng(SEED + 5);
  let nextBody = OTHER_400_BODIES[0];

  await withLocalServer((_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify(nextBody));
  }, async ({ baseUrl, requests }) => {
    const trials = 16;
    for (let i = 0; i < trials; i++) {
      const { provider, model } = UNKNOWN_MODEL_CASES[i % UNKNOWN_MODEL_CASES.length];
      nextBody = OTHER_400_BODIES[i % OTHER_400_BODIES.length];
      const smart = rng() < 0.5;
      const userText = randomText(rng, `a4-other-${i}`);
      const imageDataUrl = randomImageDataUrl(rng);
      const beforeCount = requests.length;

      const llm = createLLM(makeSettings(provider, model, { smart, baseUrl }));
      let caught = null;
      try {
        await llm.stream({
          system: 'Be concise.',
          turns: randomTurns(rng, userText),
          imageDataUrl,
          onToken: () => {}
        });
      } catch (err) {
        caught = err;
      }

      assert.equal(requests.length - beforeCount, 1, 'must make exactly 1 request');
      assert.ok(caught instanceof Error, 'must reject on 400');
      assert.notEqual(
        caught.unsupportedImage,
        true,
        `A4 violated: other 400 "${nextBody.error.message}" was misclassified as unsupportedImage`
      );
      assert.ok(
        caught.message.includes(nextBody.error.message),
        `A4 violated: other 400 should keep original error text "${nextBody.error.message}", got: ${caught.message}`
      );
    }
  });
});

test('A4: isUnsupportedImageError and formatProviderErrorMessage agree on 400/422 vs other 400s', () => {
  const makeSdkErr = (status, msg) => {
    const e = new Error(`${status} ${msg}`);
    e.status = status;
    e.error = { message: msg, type: 'invalid_request_error' };
    return e;
  };
  for (const status of [400, 422]) {
    const err = makeSdkErr(status, "'messages.1.content' : value must be a string");
    assert.equal(isUnsupportedImageError(err), true);
    const formatted = formatProviderErrorMessage(err, 'groq', 'llama-3.3-70b-versatile');
    const text = formatted instanceof Error ? formatted.message : formatted;
    assert.ok(text.includes('llama-3.3-70b-versatile'));
  }
  const tooLarge = makeSdkErr(400, 'Image is too large: exceeds 20MB limit.');
  assert.equal(isUnsupportedImageError(tooLarge), false);
  const formattedLarge = formatProviderErrorMessage(tooLarge, 'openai', 'gpt-4o');
  const largeText = formattedLarge instanceof Error ? formattedLarge.message : formattedLarge;
  assert.ok(largeText.includes('Image is too large'));
});

const EDGE_NON_UNSUPPORTED_400_MESSAGES = [
  'Image format image/webp is not supported',
  'This model does not support image format webp',
  "Invalid value for 'content': expected a string, got null.",
  'messages[0].content[1].text must be a string',
  'tools are not supported'
];

test('A4: format-specific, null-content, nested-text, and tools 400s stay as they were', async () => {
  const rng = makeRng(SEED + 41);
  let nextMessage = EDGE_NON_UNSUPPORTED_400_MESSAGES[0];

  await withLocalServer((_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: nextMessage, type: 'invalid_request_error' } }));
  }, async ({ baseUrl, requests }) => {
    for (let i = 0; i < EDGE_NON_UNSUPPORTED_400_MESSAGES.length; i++) {
      nextMessage = EDGE_NON_UNSUPPORTED_400_MESSAGES[i];
      const { provider, model } = UNKNOWN_MODEL_CASES[i % UNKNOWN_MODEL_CASES.length];
      const smart = rng() < 0.5;
      const userText = randomText(rng, `a4-edge1-${i}`);
      const imageDataUrl = randomImageDataUrl(rng);
      const beforeCount = requests.length;

      const directErr = Object.assign(new Error(`400 ${nextMessage}`), {
        status: 400,
        error: { message: nextMessage, type: 'invalid_request_error' }
      });
      assert.equal(
        isUnsupportedImageError(directErr),
        false,
        `A4 edge (1) violated: isUnsupportedImageError misclassified "${nextMessage}"`
      );
      const formatted = formatProviderErrorMessage(directErr, provider, model);
      const formattedText = formatted instanceof Error ? formatted.message : formatted;
      assert.ok(
        formattedText.includes(nextMessage),
        `A4 edge (1) violated: formatProviderErrorMessage rewrote "${nextMessage}" into "${formattedText}"`
      );

      const llm = createLLM(makeSettings(provider, model, { smart, baseUrl }));
      let caught = null;
      try {
        await llm.stream({
          system: 'Be concise.',
          turns: randomTurns(rng, userText),
          imageDataUrl,
          onToken: () => {}
        });
      } catch (err) {
        caught = err;
      }

      assert.equal(requests.length - beforeCount, 1, 'must make exactly 1 request');
      assert.ok(caught instanceof Error, 'must reject on 400');
      assert.notEqual(
        caught.unsupportedImage,
        true,
        `A4 edge (1) violated on wire: "${nextMessage}" was misclassified as unsupportedImage`
      );
      assert.ok(
        caught.message.includes(nextMessage),
        `A4 edge (1) violated on wire: expected original message "${nextMessage}", got "${caught.message}"`
      );
    }
  });
});

test('A4: clear unsupported-image error must not appear when the question had no picture at all', async () => {
  const rng = makeRng(SEED + 42);
  const serverBodies = [
    ...CONTENT_STRING_OR_UNSUP_BODIES,
    ...DOES_NOT_SUPPORT_IMAGE_BODIES
  ];
  let nextStatus = 400;
  let nextBody = serverBodies[0];

  await withLocalServer((_req, res) => {
    res.writeHead(nextStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify(nextBody));
  }, async ({ baseUrl, requests }) => {
    for (let i = 0; i < serverBodies.length; i++) {
      const { provider, model } = UNKNOWN_MODEL_CASES[i % UNKNOWN_MODEL_CASES.length];
      nextStatus = i % 2 === 0 ? 400 : 422;
      nextBody = serverBodies[i];
      const noImageVariant = [undefined, null, ''][i % 3];
      const userText = randomText(rng, `a4-noimg-${i}`);
      const beforeCount = requests.length;

      const llm = createLLM(makeSettings(provider, model, { smart: i % 2 === 1, baseUrl }));
      const params = {
        system: 'Be concise.',
        turns: randomTurns(rng, userText),
        onToken: () => {}
      };
      if (noImageVariant !== undefined) params.imageDataUrl = noImageVariant;

      let caught = null;
      try {
        await llm.stream(params);
      } catch (err) {
        caught = err;
      }

      assert.equal(requests.length - beforeCount, 1, 'must make exactly 1 request');
      assert.ok(caught instanceof Error, 'must reject on 400/422');
      assert.notEqual(
        caught.unsupportedImage,
        true,
        `A4 edge (2) violated: no-picture question got unsupportedImage === true for server message "${nextBody.error.message}" (got: "${caught.message}")`
      );
      assert.notEqual(
        caught.message,
        unsupportedImageMessage(provider, model),
        `A4 edge (2) violated: no-picture question got clear unsupported-image message for "${nextBody.error.message}"`
      );
      assert.ok(
        caught.message.includes(nextBody.error.message),
        `A4 edge (2) violated: no-picture question should keep original server error "${nextBody.error.message}", got "${caught.message}"`
      );
    }
  });
});

// ---- A5: slide captions stop after first such error and tell the person once -

function createSlidesHarness(settings) {
  const mainSrc = readSource('main.js');
  const captionSlideSrc = fnFrom(mainSrc, 'async function captionSlide(imageDataUrl, transcriptSlice) {');
  const pollSlidesSrc = fnFrom(mainSrc, 'async function pollSlides() {');

  const sent = [];
  const logs = [];
  let screenshotCalls = 0;
  let frameSeq = 0;
  const slideStore = createSlideStore({ maxSlides: 50 });

  const ctx = vm.createContext({
    state: { capturing: true },
    slideBusy: false,
    slideDisabled: false,
    slideLastHash: null,
    slideStableCount: 0,
    slideTxCursor: 0,
    transcript: [{ channel: 'them', text: 'Look at this architecture diagram.' }],
    DEFAULT_STABLE_REQUIRED: 1,
    STREAM_INACTIVITY_MS: 25000,
    store: { getSettings: () => settings },
    createLLM,
    giveUpTimer,
    buildSlideSystem,
    buildSlideUser,
    slideStore,
    getSlidesConfig: () => ({ enabled: true, intervalMs: 3000, threshold: 5, maxSlides: 50 }),
    captureHashFrame: async () => ({ width: 16, height: 16, data: Buffer.alloc(16 * 16 * 4, ++frameSeq) }),
    hashRGBA: () => `hash-${frameSeq}`,
    shouldEmitSlide: () => ({ emit: true, stableCount: 1, distance: 16 }),
    captureScreenshot: async () => {
      screenshotCalls++;
      return `data:image/jpeg;base64,SLIDEFRAME${screenshotCalls}`;
    },
    send: (channel, payload) => { sent.push({ channel, payload }); },
    recordEvent: () => {},
    console: { log: (...args) => logs.push(args.join(' ')) }
  });

  vm.runInContext(`${captionSlideSrc}\n${pollSlidesSrc}`, ctx);
  return {
    pollSlides: () => ctx.pollSlides(),
    sent,
    logs,
    getScreenshotCalls: () => screenshotCalls,
    isSlideDisabled: () => ctx.slideDisabled
  };
}

test('A5: slide captions stop after the first pre-flight unsupported-image error and notify once', async () => {
  await withLocalServer(sendOkSse, async ({ requests }) => {
    const settings = makeSettings('groq', 'openai/gpt-oss-120b', { smart: true });
    const harness = createSlidesHarness(settings);

    await harness.pollSlides();
    await harness.pollSlides();
    await harness.pollSlides();

    assert.equal(requests.length, 0, 'pre-flight text-only model must send 0 requests');
    assert.equal(harness.isSlideDisabled(), true, 'slideDisabled must flip true after first unsupported-image error');
    assert.equal(harness.getScreenshotCalls(), 1, 'subsequent polls must stop before capturing another screenshot');

    const statusEvents = harness.sent.filter((e) => e.channel === 'status');
    assert.equal(statusEvents.length, 1, 'must tell the person exactly once');
    assert.ok(
      statusEvents[0].payload.message.includes('openai/gpt-oss-120b'),
      `status message should explain the model issue, got: ${statusEvents[0].payload.message}`
    );
  });
});

test('A5: slide captions stop after the first 400/422 unsupported-image error from a custom model and notify once', async () => {
  await withLocalServer((_req, res) => {
    res.writeHead(422, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'This model does not support image inputs.' } }));
  }, async ({ baseUrl, requests }) => {
    const settings = makeSettings('custom', 'custom-text-model', { baseUrl });
    const harness = createSlidesHarness(settings);

    await harness.pollSlides();
    await harness.pollSlides();
    await harness.pollSlides();

    assert.equal(requests.length, 1, 'must send only 1 request and stop after first unsupported-image error');
    assert.equal(harness.isSlideDisabled(), true, 'slideDisabled must flip true');
    assert.equal(harness.getScreenshotCalls(), 1, 'no further screenshot captures after pausing');

    const statusEvents = harness.sent.filter((e) => e.channel === 'status');
    assert.equal(statusEvents.length, 1, 'must tell the person exactly once');
    assert.ok(statusEvents[0].payload.message.includes('custom-text-model'));
  });
});

test('A5: slide captions do not permanently pause on a non-unsupported 400 (image too large)', async () => {
  await withLocalServer((_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Image is too large: exceeds 20MB limit.' } }));
  }, async ({ baseUrl, requests }) => {
    const settings = makeSettings('custom', 'custom-vision-model', { baseUrl });
    const harness = createSlidesHarness(settings);

    await harness.pollSlides();
    await harness.pollSlides();

    assert.equal(requests.length, 2, 'other 400s should not permanently disable slide captioning');
    assert.equal(harness.isSlideDisabled(), false);
    assert.equal(harness.sent.filter((e) => e.channel === 'status').length, 0);
  });
});
