// A second request costs time and money: the waits, the watchdog and the number of requests.
const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('http');
const Module = require('node:module');

let script = [];
const realLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === '@google/genai') return { GoogleGenAI: class { constructor() { this.models = { generateContentStream: async () => { const step = script.shift(); if (step instanceof Error) throw step; return step; } }; } } };
  return realLoad.call(this, request, parent, isMain);
};
const { createLLM } = require('../src/llm');
const { giveUpTimer } = require('../src/give-up');

const ask = (settings, params) => createLLM(settings).stream({ system: 's', turns: [{ role: 'user', text: 'q' }], onToken: () => {}, ...params });
const gemini = { provider: 'gemini', apiKeys: { gemini: 'k' }, models: {} };
const busy = (quota, wait) => Object.assign(new Error(`{"error":{"code":429,"details":[{"quotaId":"${quota}"},{"retryDelay":"${wait}"}]}}`), { status: 429 });

test('Gemini 429: the wait does not use up the time of the next request, and cue says why it waits', async () => {
  // 100 times faster: the watchdog of 25 s, a wait of 20 s, an answer after 8 s.
  const guard = giveUpTimer(250, 'the model stopped responding');
  const late = (async function* () { await new Promise((r) => setTimeout(r, 80)); yield { text: 'ok', candidates: [{ finishReason: 'STOP' }] }; })();
  script = [busy('GenerateRequestsPerMinute', '0.2s'), late];
  const said = [];
  const answer = await Promise.race([ask(gemini, { signal: guard.signal, onActivity: () => guard.rearm(), onAskAgain: ({ message }) => said.push(message) }), guard.expired]);
  guard.clear();
  assert.equal(answer, 'ok');
  assert.match(said[0], /asks cue to wait.*cue asks again in 1s/);
});

test('Gemini 429: a used-up day is told at once', async () => {
  script = [busy('GenerateRequestsPerDayPerProjectPerModel-FreeTier', '0.01s')];
  await assert.rejects(ask(gemini), /429/);
});

// Google answers a streamed request with "text/event-stream", also when it
// refuses it, and then its SDK packs Google's JSON into a second JSON
// (seen Dec 30 2026 with @google/genai and a false key).
const streamed = (status, error) => Object.assign(new Error(JSON.stringify({ error: { message: JSON.stringify({ error }, null, 2), code: status, status: 'x' } })), { status });

test('Gemini 429 and 400 as the SDK gives them for a stream', async () => {
  const limit = streamed(429, { code: 429, message: 'Resource has been exhausted', details: [{ retryDelay: '0.01s' }] });
  script = [limit, [{ text: 'ok', candidates: [{ finishReason: 'STOP' }] }]];
  assert.equal(await ask(gemini), 'ok');
  script = [streamed(400, { code: 400, message: 'Request payload size exceeds the limit.', status: 'INVALID_ARGUMENT' })];
  await assert.rejects(ask(gemini), { message: 'Google did not accept this request: Request payload size exceeds the limit.' });
});

async function claude(answer, model, params) {
  const caps = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { caps.push(JSON.parse(body).max_tokens); answer(res); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const before = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  try {
    const result = await ask({ provider: 'anthropic', apiKeys: { anthropic: 'k' }, models: { anthropic: { fast: model } } }, params).catch((e) => e);
    return { result, caps };
  } finally {
    if (before === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = before;
    server.closeAllConnections();
    server.close();
  }
}

test('Claude 5 at its rate limit gets the three requests of the SDK, not six', async () => {
  const { caps } = await claude((res) => {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after-ms': '5' });
    res.end('{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}');
  }, 'claude-sonnet-5-6');
  assert.deepEqual(caps, [2748, 2748, 2748]);
});

test('Claude 5 that only thinks gives signs of life (its thinking text is empty, the SDK hides the pings)', async () => {
  const kinds = [];
  const { result } = await claude((res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', content: [], model: 'x', usage: {} } });
    send('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } });
    setTimeout(() => send('ping', {}), 40);
    setTimeout(() => {
      send('content_block_start', { index: 1, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'ok' } });
      send('message_delta', { delta: { stop_reason: 'end_turn' }, usage: {} });
      send('message_stop', {});
      res.end();
    }, 80);
  }, 'claude-sonnet-5-6', { onActivity: (kind) => kinds.push(kind) });
  assert.equal(result, 'ok');
  assert.ok(kinds.filter((kind) => kind === 'thinking').length >= 2, kinds.join());
});
