// Independent tests for Fix B: own-key thinking headroom (rules B1 to B6).
// Uses real provider SDKs over a local HTTP stand-in server (no network, no keys).
const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const Module = require('node:module');

const RealOpenAI = require('openai');
const RealAnthropic = require('@anthropic-ai/sdk');

let activeLocalOrigin = null;
const originalModuleLoad = Module._load;

// Keep 100% of real SDK request building, HTTP transport, SSE parsing, and error handling;
// redirect only the target origin to our local 127.0.0.1 stand-in server.
function makeLocalOpenAIClass() {
  class LocalOpenAI extends RealOpenAI {
    constructor(opts = {}) {
      if (!activeLocalOrigin) {
        throw new Error('Blocked outbound OpenAI client creation outside local stand-in server');
      }
      const origBase = opts.baseURL || 'https://api.openai.com/v1';
      const parsed = new URL(origBase);
      super({ ...opts, baseURL: `${activeLocalOrigin}${parsed.pathname}`, maxRetries: 0 });
    }
  }
  for (const key of Object.keys(RealOpenAI)) {
    if (!(key in LocalOpenAI)) LocalOpenAI[key] = RealOpenAI[key];
  }
  if (RealOpenAI.AzureOpenAI) {
    LocalOpenAI.AzureOpenAI = class LocalAzureOpenAI extends RealOpenAI.AzureOpenAI {
      constructor(opts = {}) {
        if (!activeLocalOrigin) {
          throw new Error('Blocked outbound AzureOpenAI client creation outside local stand-in server');
        }
        super({ ...opts, endpoint: activeLocalOrigin, maxRetries: 0 });
      }
    };
  }
  return LocalOpenAI;
}

function makeLocalAnthropicClass() {
  class LocalAnthropic extends RealAnthropic {
    constructor(opts = {}) {
      if (!activeLocalOrigin) {
        throw new Error('Blocked outbound Anthropic client creation outside local stand-in server');
      }
      super({ ...opts, baseURL: activeLocalOrigin, maxRetries: 0 });
    }
  }
  for (const key of Object.keys(RealAnthropic)) {
    if (!(key in LocalAnthropic)) LocalAnthropic[key] = RealAnthropic[key];
  }
  return LocalAnthropic;
}

const LocalOpenAI = makeLocalOpenAIClass();
const LocalAnthropic = makeLocalAnthropicClass();

Module._load = function loadWithLocalSDKs(request, parent, isMain) {
  if (request === 'openai') return LocalOpenAI;
  if (request === '@anthropic-ai/sdk') return LocalAnthropic;
  return originalModuleLoad.call(this, request, parent, isMain);
};

test.after(() => {
  Module._load = originalModuleLoad;
});

const {
  createLLM,
  geminiGenerationConfig,
  ownKeyOutputCap,
  isThinkingModel,
  usesMaxCompletionTokens,
  LENGTH_EMPTY_MESSAGE,
  CURRENT_GEMINI_DEFAULT,
  CURRENT_ANTHROPIC_DEFAULT_FAST,
  CURRENT_ANTHROPIC_DEFAULT_SMART,
  modelAcceptsImages
} = require('../src/llm');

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
    'Explain binary search invariants briefly.',
    'What is the time complexity of merge sort?',
    'Summarize the tradeoff shown on screen.',
    'Give a concise 2-sentence answer for this interview question.'
  ];
  const suffix = Math.floor(rng() * 100000).toString(36);
  return `${pick(rng, prompts)} [${label}-${suffix}]`;
}

function randomImageDataUrl(rng) {
  const mime = pick(rng, ['image/jpeg', 'image/png']);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let b64 = '';
  for (let i = 0; i < 32; i++) b64 += alphabet[Math.floor(rng() * alphabet.length)];
  return `data:${mime};base64,${b64}`;
}

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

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
  activeLocalOrigin = origin;

  // Redirect Gemini / Ollama / any SDK fetch calls to 127.0.0.1; block any other network.
  globalThis.fetch = function localOnlyFetch(input, init) {
    const rawUrl = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url);
    const target = new URL(rawUrl);
    if (target.hostname !== '127.0.0.1' && target.hostname !== 'localhost') {
      target.protocol = 'http:';
      target.hostname = '127.0.0.1';
      target.port = String(port);
      if (input instanceof Request) {
        return origFetch(new Request(target.href, input), init);
      }
      return origFetch(target.href, init);
    }
    return origFetch(input, init);
  };

  try {
    return await fn({ origin, baseUrl, port, requests });
  } finally {
    activeLocalOrigin = null;
    globalThis.fetch = origFetch;
    server.closeAllConnections && server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function sendProtocolOk(req, res) {
  if (req.url.includes('/messages')) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: req.body.model || 'claude', stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}\n\n`);
    res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })}\n\n`);
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
    return;
  }
  if (req.url.includes('streamGenerateContent')) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(sse({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }));
    res.end();
    return;
  }
  if (req.url.includes('/api/chat')) {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write(`${JSON.stringify({ model: req.body.model, message: { role: 'assistant', content: 'ok' }, done: false })}\n`);
    res.write(`${JSON.stringify({ model: req.body.model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' })}\n`);
    res.end();
    return;
  }
  // OpenAI-compatible SSE
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(sse({ id: 'cmpl-1', object: 'chat.completion.chunk', created: 0, model: req.body.model || 'test', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] }));
  res.write(sse({ id: 'cmpl-1', object: 'chat.completion.chunk', created: 0, model: req.body.model || 'test', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
  res.write('data: [DONE]\n\n');
  res.end();
}

function makeSettings(provider, model, { smart = false, baseUrl = '', origin = '' } = {}) {
  return {
    provider,
    smart,
    baseUrl: provider === 'custom' ? baseUrl : '',
    azureEndpoint: provider === 'azure' ? origin : '',
    minimaxRegion: 'global_en',
    apiKeys: {
      openai: 'test-openai-key',
      anthropic: 'test-anthropic-key',
      gemini: 'test-gemini-key',
      groq: 'test-groq-key',
      deepseek: 'test-deepseek-key',
      minimax: 'test-minimax-key',
      cerebras: 'test-cerebras-key',
      custom: 'test-custom-key',
      azure: 'test-azure-key',
      ollama: origin || 'http://127.0.0.1:11434',
      publik: 'pk_test_abcdefghijkl_abcdefghijklmnopqrstuvwxyz012345'
    },
    publik: { baseUrl },
    models: {
      [provider]: { fast: model, smart: model }
    }
  };
}

const THINKING_MODELS = [
  { provider: 'openai', model: 'o1' },
  { provider: 'openai', model: 'o1-mini' },
  { provider: 'openai', model: 'o3' },
  { provider: 'openai', model: 'o3-mini' },
  { provider: 'openai', model: 'o4-mini' },
  { provider: 'openai', model: 'gpt-5' },
  { provider: 'openai', model: 'gpt-5-mini' },
  { provider: 'deepseek', model: 'deepseek-v4-pro' },
  { provider: 'deepseek', model: 'deepseek-r1' },
  { provider: 'groq', model: 'deepseek-r1-distill-llama-70b' },
  { provider: 'groq', model: 'qwen-qwq-32b' },
  { provider: 'groq', model: 'qwen/qwen3-32b' },
  { provider: 'groq', model: 'openai/gpt-oss-120b' },
  { provider: 'minimax', model: 'MiniMax-M2.7' },
  { provider: 'minimax', model: 'MiniMax-M3' },
  { provider: 'cerebras', model: 'qwen-3.8-27b' },
  { provider: 'custom', model: 'deepseek-r1' },
  { provider: 'custom', model: 'qwq-32b' },
  { provider: 'custom', model: 'google/gemini-3-pro-preview' },
  { provider: 'custom', model: 'anthropic/claude-3.7-sonnet:thinking' }
];

const NON_THINKING_MODELS = [
  { provider: 'openai', model: 'gpt-4o' },
  { provider: 'openai', model: 'gpt-4o-mini' },
  { provider: 'openai', model: 'gpt-4.1' },
  { provider: 'openai', model: 'gpt-3.5-turbo' },
  { provider: 'groq', model: 'moonshotai/kimi-k2-instruct-0905' },
  { provider: 'groq', model: 'meta-llama/llama-4-scout-17b-16e-instruct' },
  { provider: 'deepseek', model: 'deepseek-flash' },
  { provider: 'custom', model: 'llama-3.3-70b-instruct' },
  { provider: 'custom', model: 'mistral-large-latest' },
  { provider: 'custom', model: 'anthropic/claude-sonnet-4.5' },
  { provider: 'custom', model: 'google/gemma-3-27b-it:free' }
];

// ---- B1: own-key thinking headroom vs exact visible limit -------------------

test('B1: own-key thinking models get visible + 2048 (fast text, or Groq) or + 4096 (smart or image); others get exact visible limit (seeded generator)', async () => {
  const rng = makeRng(SEED + 101);
  const allSpecs = [
    ...THINKING_MODELS.map((s) => ({ ...s, thinking: true })),
    ...NON_THINKING_MODELS.map((s) => ({ ...s, thinking: false }))
  ];

  // Guarantee every model is exercised across all 4 (smart x hasImage) combinations, plus random draws.
  const trials = [];
  for (const spec of allSpecs) {
    for (const smart of [false, true]) {
      for (const hasImage of [false, true]) {
        trials.push({ ...spec, smart, hasImage, explicitMax: undefined });
      }
    }
  }
  for (let i = 0; i < 20; i++) {
    const spec = pick(rng, allSpecs);
    trials.push({
      ...spec,
      smart: rng() < 0.5,
      hasImage: rng() < 0.5,
      explicitMax: rng() < 0.4 ? pick(rng, [300, 500, 900]) : undefined
    });
  }

  await withLocalServer(sendProtocolOk, async ({ baseUrl, origin, requests }) => {
    for (let i = 0; i < trials.length; i++) {
      const { provider, model, thinking, smart, explicitMax } = trials[i];
      // A text-only model sends no request for a picture (test/groq-screenshot-clear-error.test.js).
      const hasImage = trials[i].hasImage && modelAcceptsImages(provider, model);
      const visible = explicitMax !== undefined ? explicitMax : (smart ? 1400 : 700);
      // A free Groq key has 8,000 tokens a minute: always the smaller room.
      const expectedHeadroom = thinking ? ((smart || hasImage) && provider !== 'groq' ? 4096 : 2048) : 0;
      const expectedLimit = visible + expectedHeadroom;

      const userText = randomText(rng, `b1-${i}`);
      const imageDataUrl = hasImage ? randomImageDataUrl(rng) : undefined;
      const before = requests.length;

      const llm = createLLM(makeSettings(provider, model, { smart, baseUrl, origin }));
      const params = {
        system: 'Be concise.',
        turns: [{ role: 'user', text: userText }],
        onToken: () => {}
      };
      if (hasImage) params.imageDataUrl = imageDataUrl;
      if (explicitMax !== undefined) params.maxTokens = explicitMax;

      const out = await llm.stream(params);
      assert.equal(out, 'ok');
      assert.equal(requests.length - before, 1, `B1: ${provider}/${model} must send 1 request`);

      const body = requests[requests.length - 1].body;
      const sentLimit = body.max_completion_tokens !== undefined ? body.max_completion_tokens : body.max_tokens;
      assert.equal(
        sentLimit,
        expectedLimit,
        `B1 violated for ${provider}/${model} (thinking=${thinking}, smart=${smart}, hasImage=${hasImage}, visible=${visible}): sent ${sentLimit}, expected ${expectedLimit}`
      );
    }
  });
});

test('B1: exported isThinkingModel and ownKeyOutputCap match rule B1', () => {
  for (const { provider, model } of THINKING_MODELS) {
    assert.equal(isThinkingModel(provider, model), true, `isThinkingModel(${provider}, ${model}) must be true`);
    assert.equal(ownKeyOutputCap(700, { provider, model, smart: false, hasImage: false }), 700 + 2048);
    assert.equal(ownKeyOutputCap(700, { provider, model, smart: false, hasImage: true }), 700 + (provider === 'groq' ? 2048 : 4096));
    assert.equal(ownKeyOutputCap(1400, { provider, model, smart: true, hasImage: false }), 1400 + (provider === 'groq' ? 2048 : 4096));
    assert.equal(ownKeyOutputCap(1400, { provider, model, smart: true, hasImage: true }), 1400 + (provider === 'groq' ? 2048 : 4096));
  }
  for (const { provider, model } of NON_THINKING_MODELS) {
    assert.equal(isThinkingModel(provider, model), false, `isThinkingModel(${provider}, ${model}) must be false`);
    assert.equal(ownKeyOutputCap(700, { provider, model, smart: false, hasImage: false }), 700);
    assert.equal(ownKeyOutputCap(700, { provider, model, smart: false, hasImage: true }), 700);
    assert.equal(ownKeyOutputCap(1400, { provider, model, smart: true, hasImage: false }), 1400);
    assert.equal(ownKeyOutputCap(1400, { provider, model, smart: true, hasImage: true }), 1400);
  }
});

// ---- B2: max_completion_tokens vs max_tokens --------------------------------

test('B2: OpenAI o1/o3/o4/gpt-5 use max_completion_tokens and never max_tokens; all other providers and models keep max_tokens (seeded generator)', async () => {
  const rng = makeRng(SEED + 102);

  const openaiCompletionTokenModels = [
    'o1', 'o1-mini', 'o1-pro', 'o3', 'o3-mini', 'o4-mini', 'gpt-5', 'gpt-5-mini', 'gpt-5.2'
  ];
  const openaiLegacyTokenModels = [
    'gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-3.5-turbo'
  ];
  const otherProviderCases = [
    { provider: 'groq', model: 'moonshotai/kimi-k2-instruct-0905' },
    { provider: 'groq', model: 'deepseek-r1-distill-llama-70b' },
    { provider: 'deepseek', model: 'deepseek-v4-pro' },
    { provider: 'deepseek', model: 'deepseek-flash' },
    { provider: 'minimax', model: 'MiniMax-M2.7' },
    { provider: 'minimax', model: 'MiniMax-M3' },
    { provider: 'cerebras', model: 'qwen-3.8-27b' },
    { provider: 'custom', model: 'o3-mini' },
    { provider: 'custom', model: 'gpt-5' },
    { provider: 'custom', model: 'my-local-model' },
    { provider: 'publik', model: 'publik-fast' }
  ];

  const cases = [
    ...openaiCompletionTokenModels.map((model) => ({ provider: 'openai', model, expectCompletionField: true })),
    ...openaiLegacyTokenModels.map((model) => ({ provider: 'openai', model, expectCompletionField: false })),
    { provider: 'azure', model: 'gpt-4o', expectCompletionField: true },
    { provider: 'azure', model: 'o3-mini', expectCompletionField: true },
    { provider: 'azure', model: 'gpt-5', expectCompletionField: true },
    ...otherProviderCases.map((c) => ({ ...c, expectCompletionField: false }))
  ];

  await withLocalServer(sendProtocolOk, async ({ baseUrl, origin, requests }) => {
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < cases.length; i++) {
        const { provider, model, expectCompletionField } = cases[i];
        const smart = round === 1;
        const hasImage = rng() < 0.5 && modelAcceptsImages(provider, model);
        const userText = randomText(rng, `b2-${round}-${i}`);
        const before = requests.length;

        const llm = createLLM(makeSettings(provider, model, { smart, baseUrl, origin }));
        const params = {
          system: 'Be concise.',
          turns: [{ role: 'user', text: userText }],
          onToken: () => {}
        };
        if (hasImage) params.imageDataUrl = randomImageDataUrl(rng);

        await llm.stream(params);
        assert.equal(requests.length - before, 1, `${provider}/${model} must send 1 request`);
        const body = requests[requests.length - 1].body;

        if (expectCompletionField) {
          assert.equal(usesMaxCompletionTokens(provider, model), true, `usesMaxCompletionTokens(${provider}, ${model}) must be true`);
          assert.equal(typeof body.max_completion_tokens, 'number', `B2 violated: ${provider}/${model} must send numeric max_completion_tokens`);
          assert.equal('max_tokens' in body, false, `B2 violated: ${provider}/${model} must never send max_tokens`);
        } else {
          assert.equal(usesMaxCompletionTokens(provider, model), false, `usesMaxCompletionTokens(${provider}, ${model}) must be false`);
          assert.equal(typeof body.max_tokens, 'number', `B2 violated: ${provider}/${model} must keep max_tokens`);
          assert.equal('max_completion_tokens' in body, false, `B2 violated: ${provider}/${model} must not send max_completion_tokens`);
        }
      }
    }
  });
});

// ---- B3: Gemini single headroom, Anthropic unchanged ------------------------

test('B3: Gemini gets its extra thinking room once, not twice (fast, smart, and image)', async () => {
  await withLocalServer(sendProtocolOk, async ({ origin, requests }) => {
    const scenarios = [
      { smart: false, hasImage: false, visible: 700, explicitMax: undefined, model: CURRENT_GEMINI_DEFAULT },
      { smart: false, hasImage: true, visible: 700, explicitMax: undefined, model: CURRENT_GEMINI_DEFAULT },
      { smart: false, hasImage: true, visible: 300, explicitMax: 300, model: CURRENT_GEMINI_DEFAULT },
      { smart: true, hasImage: false, visible: 1400, explicitMax: undefined, model: 'gemini-3.1-pro-preview' },
      { smart: true, hasImage: true, visible: 1400, explicitMax: undefined, model: 'gemini-3.1-pro-preview' }
    ];

    for (const sc of scenarios) {
      const before = requests.length;
      const llm = createLLM(makeSettings('gemini', sc.model, { smart: sc.smart, origin }));
      const params = {
        system: 'Be concise.',
        turns: [{ role: 'user', text: 'Summarize the diagram.' }],
        onToken: () => {}
      };
      if (sc.hasImage) params.imageDataUrl = 'data:image/jpeg;base64,AAAA';
      if (sc.explicitMax !== undefined) params.maxTokens = sc.explicitMax;

      const out = await llm.stream(params);
      assert.equal(out, 'ok');
      assert.equal(requests.length - before, 1, 'Gemini must send 1 request');

      const body = requests[requests.length - 1].body;
      const maxOut = body.generationConfig && body.generationConfig.maxOutputTokens;
      const singleCfg = geminiGenerationConfig({ system: 'Be concise.', maxTokens: sc.visible, thinking: sc.smart });

      assert.equal(
        maxOut,
        singleCfg.maxOutputTokens,
        `B3 violated for Gemini (smart=${sc.smart}, hasImage=${sc.hasImage}): wire maxOutputTokens=${maxOut}, expected single headroom ${singleCfg.maxOutputTokens}`
      );
      assert.ok(maxOut > sc.visible, 'Gemini should still receive its single headroom');
      assert.ok(maxOut < sc.visible + 2 * 4096, 'Gemini must never get double headroom');
    }
  });
});

test('B3: Anthropic: Haiku 4.5 keeps the plain cap, Sonnet 5.6 (it always thinks) gets room; the request shape is unchanged', async () => {
  await withLocalServer(sendProtocolOk, async ({ origin, requests }) => {
    const scenarios = [
      { smart: false, hasImage: false, expectedMax: 700, model: CURRENT_ANTHROPIC_DEFAULT_FAST },
      { smart: false, hasImage: true, expectedMax: 700, model: CURRENT_ANTHROPIC_DEFAULT_FAST },
      { smart: true, hasImage: false, expectedMax: 1400 + 4096, model: CURRENT_ANTHROPIC_DEFAULT_SMART },
      { smart: true, hasImage: true, expectedMax: 1400 + 4096, model: CURRENT_ANTHROPIC_DEFAULT_SMART }
    ];

    for (const sc of scenarios) {
      const before = requests.length;
      const llm = createLLM(makeSettings('anthropic', sc.model, { smart: sc.smart, origin }));
      const params = {
        system: 'Be concise.',
        turns: [{ role: 'user', text: 'Answer briefly.' }],
        onToken: () => {}
      };
      if (sc.hasImage) params.imageDataUrl = 'data:image/jpeg;base64,AAAA';

      const out = await llm.stream(params);
      assert.equal(out, 'ok');
      assert.equal(requests.length - before, 1, 'Anthropic must send 1 request');

      const body = requests[requests.length - 1].body;
      assert.equal(
        body.max_tokens,
        sc.expectedMax,
        `B3 violated for Anthropic ${sc.model} (smart=${sc.smart}, hasImage=${sc.hasImage}): max_tokens=${body.max_tokens}, expected ${sc.expectedMax}`
      );
      assert.equal('max_completion_tokens' in body, false);
      assert.equal('reasoning_effort' in body, false);
      assert.equal('thinking' in body, false);
    }
  });
});

// ---- B4: length stop with no text -> 1 request + "whole length limit" msg ---

test('B4: an own-key answer ending for length with no text is asked once more, then shows the "whole length limit" message', async () => {
  await withLocalServer((req, res) => {
    if (req.url.includes('/messages')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_len', type: 'message', role: 'assistant', content: [], model: req.body.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 700 } } })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: 700 } })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
      return;
    }
    if (req.url.includes('streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(sse({ candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'reasoning only' }] }, finishReason: 'MAX_TOKENS' }] }));
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(sse({ id: 'cmpl-len', object: 'chat.completion.chunk', created: 0, model: req.body.model, choices: [{ index: 0, delta: { reasoning: 'still thinking' }, finish_reason: null }] }));
    res.write(sse({ id: 'cmpl-len', object: 'chat.completion.chunk', created: 0, model: req.body.model, choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }));
    res.write('data: [DONE]\n\n');
    res.end();
  }, async ({ baseUrl, origin, requests }) => {
    const cases = [
      { provider: 'openai', model: 'o3-mini', smart: false },
      { provider: 'openai', model: 'gpt-5', smart: true },
      { provider: 'deepseek', model: 'deepseek-v4-pro', smart: true },
      { provider: 'custom', model: 'deepseek-r1', smart: false },
      { provider: 'gemini', model: CURRENT_GEMINI_DEFAULT, smart: false },
      { provider: 'anthropic', model: CURRENT_ANTHROPIC_DEFAULT_FAST, smart: false }
    ];

    for (const c of cases) {
      const before = requests.length;
      const llm = createLLM(makeSettings(c.provider, c.model, { smart: c.smart, baseUrl, origin }));
      let caught = null;
      try {
        await llm.stream({
          system: 'Be concise.',
          turns: [{ role: 'user', text: 'Solve this hard problem.' }],
          onToken: () => {}
        });
      } catch (err) {
        caught = err;
      }

      assert.equal(requests.length - before, 2, `B4 violated: ${c.provider}/${c.model} must make exactly 2 requests`);
      assert.ok(caught instanceof Error, `B4 violated: ${c.provider}/${c.model} must throw on empty length stop`);
      assert.match(
        caught.message,
        /whole length limit/i,
        `B4 violated: ${c.provider}/${c.model} must show the "whole length limit" message, got: ${caught.message}`
      );
      assert.equal(caught.message, LENGTH_EMPTY_MESSAGE);
    }
  });
});

// ---- B5: no reasoning_effort on any own-key request -------------------------

test('B5: no reasoning_effort field is ever sent on any own-key request', async () => {
  const cases = [
    { provider: 'openai', model: 'o1', smart: false },
    { provider: 'openai', model: 'o3-mini', smart: true },
    { provider: 'openai', model: 'o4-mini', smart: false },
    { provider: 'openai', model: 'gpt-5', smart: true },
    { provider: 'openai', model: 'gpt-4o', smart: false },
    { provider: 'groq', model: 'deepseek-r1-distill-llama-70b', smart: true },
    { provider: 'groq', model: 'moonshotai/kimi-k2-instruct-0905', smart: false },
    { provider: 'deepseek', model: 'deepseek-v4-pro', smart: true },
    { provider: 'minimax', model: 'MiniMax-M3', smart: true },
    { provider: 'cerebras', model: 'qwen-3.8-27b', smart: false },
    { provider: 'custom', model: 'deepseek-r1', smart: true },
    { provider: 'gemini', model: CURRENT_GEMINI_DEFAULT, smart: false },
    { provider: 'anthropic', model: CURRENT_ANTHROPIC_DEFAULT_SMART, smart: true },
    { provider: 'ollama', model: 'deepseek-r1:8b', smart: true }
  ];

  await withLocalServer(sendProtocolOk, async ({ baseUrl, origin, requests }) => {
    for (const c of cases) {
      const llm = createLLM(makeSettings(c.provider, c.model, { smart: c.smart, baseUrl, origin }));
      await llm.stream({
        system: 'Be concise.',
        turns: [{ role: 'user', text: 'Explain CAP theorem.' }],
        onToken: () => {}
      });
      const body = requests[requests.length - 1].body;
      assert.equal(
        'reasoning_effort' in body,
        false,
        `B5 violated: ${c.provider}/${c.model} sent reasoning_effort=${JSON.stringify(body.reasoning_effort)}`
      );
      assert.equal(
        JSON.stringify(body).includes('reasoning_effort'),
        false,
        `B5 violated: ${c.provider}/${c.model} included reasoning_effort anywhere in request body`
      );
    }
  });
});

// ---- B6: Ollama thinking pieces count as activity, no num_predict sent ------

test('B6: Ollama thinking pieces count as activity and no num_predict is sent', async () => {
  await withLocalServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write(`${JSON.stringify({ model: req.body.model, message: { role: 'assistant', content: '', thinking: 'First thought. ' }, done: false })}\n`);
    res.write(`${JSON.stringify({ model: req.body.model, message: { role: 'assistant', content: '', thinking: 'Second thought.' }, done: false })}\n`);
    res.write(`${JSON.stringify({ model: req.body.model, message: { role: 'assistant', content: 'Visible ' }, done: false })}\n`);
    res.write(`${JSON.stringify({ model: req.body.model, message: { role: 'assistant', content: 'answer.' }, done: false })}\n`);
    res.write(`${JSON.stringify({ model: req.body.model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' })}\n`);
    res.end();
  }, async ({ origin, requests }) => {
    for (const smart of [false, true]) {
      const tokens = [];
      const activity = [];
      const before = requests.length;
      const llm = createLLM(makeSettings('ollama', 'deepseek-r1:8b', { smart, origin }));

      const answer = await llm.stream({
        system: 'Be concise.',
        turns: [{ role: 'user', text: 'What is 17 * 23?' }],
        onToken: (t) => tokens.push(t),
        onActivity: (kind) => activity.push(kind)
      });

      assert.equal(requests.length - before, 1, 'Ollama must send 1 request');
      assert.equal(answer, 'Visible answer.');
      assert.deepEqual(tokens, ['Visible ', 'answer.'], 'Ollama thinking text must not leak into visible tokens');

      const thinkingEvents = activity.filter((k) => k === 'thinking');
      const textEvents = activity.filter((k) => k === 'text');
      assert.equal(thinkingEvents.length, 2, `B6 violated: expected 2 thinking activity events, got ${JSON.stringify(activity)}`);
      assert.equal(textEvents.length, 2, `B6 violated: expected 2 text activity events, got ${JSON.stringify(activity)}`);

      const body = requests[requests.length - 1].body;
      assert.equal('num_predict' in body, false, 'B6 violated: top-level num_predict must not be sent to Ollama');
      assert.equal(
        Boolean(body.options && ('num_predict' in body.options)),
        false,
        `B6 violated: options.num_predict must not be sent to Ollama, got options=${JSON.stringify(body.options)}`
      );
      assert.equal(JSON.stringify(body).includes('num_predict'), false, 'B6 violated: num_predict must not appear anywhere in Ollama request');
    }

    // Even with an explicit maxTokens cap (e.g. slide caption), Ollama still sends no num_predict.
    const llmCap = createLLM(makeSettings('ollama', 'deepseek-r1:8b', { smart: false, origin }));
    await llmCap.stream({
      system: 'Be concise.',
      turns: [{ role: 'user', text: 'Caption this.' }],
      maxTokens: 300,
      onToken: () => {}
    });
    const capBody = requests[requests.length - 1].body;
    assert.equal(JSON.stringify(capBody).includes('num_predict'), false, 'B6 violated: explicit maxTokens must still not send num_predict to Ollama');
  });
});
