// The three reports of Dec 25, each against a local server that answers like
// the real provider, through cue's real request code.
const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const Module = require('node:module');

let base = '';
const load = Module._load;
// The real openai SDK, pointed at the local server.
Module._load = function (request, parent, isMain) {
  const real = load.call(this, request, parent, isMain);
  if (request !== 'openai') return real;
  return class extends real {
    constructor(o) { super({ ...o, baseURL: base + '/v1', maxRetries: 0 }); }
  };
};
const { createLLM } = require('../src/llm');
const { readSource } = require('./source-text');
// What a new install starts with (src/store.js needs Electron, so its text is read).
const GROQ_DEFAULTS = Object.fromEntries([...readSource('src/store.js').match(/\n    groq: \{(.*)\}/)[1].matchAll(/(fast|smart): '([^']+)'/g)].map((m) => [m[1], m[2]]));

async function serve(handler, run) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => { const body = JSON.parse(raw); bodies.push(body); handler(body, res); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  try { return await run(bodies); } finally { server.closeAllConnections(); server.close(); }
}
const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const sse = (res, delta, finish) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`);
};
const ask = (settings, image, more) => createLLM(settings).stream({
  system: 's', turns: [{ role: 'user', text: 'what is 2+2' }], onToken() {},
  ...(image ? { imageDataUrl: 'data:image/png;base64,AAAA' } : {}),
  ...more
});

test('0871cec2: a text-only Ollama model answers a question that has a screenshot', async () => {
  await serve((body, res) => {
    if (body.messages.some((m) => m.images)) return json(res, 400, { error: 'this model does not support multimodal requests' });
    res.writeHead(200); res.end(JSON.stringify({ message: { content: '4' }, done: true }) + '\n');
  }, async () => {
    const settings = { provider: 'ollama', apiKeys: { ollama: base }, models: { ollama: { fast: 'qwen3:0.6b', smart: 'qwen3:0.6b' } } };
    let told = 0;
    assert.match(await ask(settings, true, { onPictureDropped: () => told++ }), /4/);
    assert.equal(told, 1, 'the person is told that the screenshot was left out');
    // A slide caption without the slide would be invented.
    await assert.rejects(ask(settings, true, { needsPicture: true }), (e) => e.unsupportedImage === true);
  });
});

test('f19b6552: an own-key thinking model has room to think and then write', async () => {
  await serve((body, res) => {
    const cap = body.max_completion_tokens || body.max_tokens;
    return cap > 1500 ? sse(res, { content: '4' }, 'stop') : sse(res, { reasoning: 'hmm' }, 'length');
  }, async () => {
    const model = 'qwen/qwen3-32b';
    const answer = await ask({ provider: 'groq', apiKeys: { groq: 'k' }, models: { groq: { fast: model, smart: model } } });
    assert.equal(answer, '4');
  });
});

const groq = (model, more) => ({ provider: 'groq', apiKeys: { groq: 'k' }, models: { groq: { fast: model, smart: model } }, ...more });
const refusesPictures = (body, res) => {
  const i = body.messages.findIndex((m) => typeof m.content !== 'string');
  if (i >= 0) return json(res, 400, { error: { message: `messages[${i}].content must be a string`, type: 'invalid_request_error' } });
  sse(res, { content: '4' }, 'stop');
};

test('2935ff39: a Groq text-only model answers a typed question that has a screenshot', async () => {
  // gpt-oss is known by its name; the other model only by its server's answer.
  for (const model of ['openai/gpt-oss-120b', 'allam-2-7b']) {
    await serve(refusesPictures, async (bodies) => {
      const told = [];
      assert.equal(await ask(groq(model), true, { onPictureDropped: ({ message }) => told.push(message) }), '4');
      assert.equal(bodies.length, 1);
      assert.equal(told.length, 1);
      assert.match(told[0], /answered without your screen.*qwen\/qwen3\.8-27b/);
    });
  }
});

test('2935ff39: the Groq models that Groq shut down on Aug 16 are not asked any more', async () => {
  await serve((body, res) => (/^llama-3\./.test(body.model)
    ? json(res, 400, { error: { message: `The model \`${body.model}\` has been decommissioned and is no longer supported.`, code: 'model_decommissioned' } })
    : sse(res, { content: '4' }, 'stop')), async (bodies) => {
    // Saved by an older cue, and the defaults of this one.
    for (const settings of [groq('llama-3.1-8b-instant'), groq('llama-3.3-70b-versatile', { smart: true }), { provider: 'groq', apiKeys: { groq: 'k' }, models: { groq: GROQ_DEFAULTS } }, { provider: 'groq', apiKeys: { groq: 'k' } }]) {
      assert.equal(await ask(settings, true), '4');
    }
    assert.ok(bodies.every((b) => b.model === 'qwen/qwen3.8-27b' && Array.isArray(b.messages[b.messages.length - 1].content)), 'and this one sees the screen');
  });
});

test('a thinking model on a free Groq key: when the room to think is over the limit, the question is asked with the plain cap', async () => {
  await serve((body, res) => (body.max_tokens > 1400
    ? json(res, 413, { error: { message: 'Request too large for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000, Requested 9120', code: 'rate_limit_exceeded' } })
    : sse(res, { content: '4' }, 'stop')), async (bodies) => {
    assert.equal(await ask(groq('openai/gpt-oss-120b', { smart: true })), '4');
    assert.deepEqual(bodies.map((b) => b.max_tokens), [1400 + 2048, 1400]);
  });
  // A limit that the plain cap meets too is told once, not asked in a loop.
  await serve((body, res) => json(res, 413, { error: { message: 'Request too large on tokens per minute (TPM): Limit 8000, Requested 9120' } }), async (bodies) => {
    await assert.rejects(ask(groq('openai/gpt-oss-120b')), /too large/i);
    assert.equal(bodies.length, 2);
  });
});
