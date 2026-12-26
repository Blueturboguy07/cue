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

test('2935ff39: a Groq text-only model never gets the array it refuses', async () => {
  await serve((body, res) => {
    const i = body.messages.findIndex((m) => typeof m.content !== 'string');
    if (i >= 0) return json(res, 400, { error: { message: `messages[${i}].content must be a string`, type: 'invalid_request_error' } });
    sse(res, { content: '4' }, 'stop');
  }, async (bodies) => {
    const model = 'llama-3.3-70b-versatile';
    let message = '';
    try { await ask({ provider: 'groq', apiKeys: { groq: 'k' }, models: { groq: { fast: model, smart: model } } }, true); }
    catch (e) { message = e.message; }
    assert.doesNotMatch(message, /must be a string/);
    assert.equal(bodies.filter((b) => b.messages.some((m) => typeof m.content !== 'string')).length, 0);
  });
});
