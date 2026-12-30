// Small findings of Dec 30: a cut answer, a 429 from Gemini, Claude 5, Google's
// 400 texts, gpt-5 behind an own name, and the Linux screen-share dialog.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('node:module');

let calls = [];
let script = []; // one entry per request: an Error, or the chunks of the stream
const next = (req) => {
  calls.push(req);
  const step = script.shift();
  if (step instanceof Error) return Promise.reject(step);
  return Promise.resolve(step);
};
const realLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'openai') return class { constructor() { this.chat = { completions: { create: next } }; } };
  if (request === '@anthropic-ai/sdk') return class { constructor() { this.messages = { create: next }; } };
  if (request === '@google/genai') return { GoogleGenAI: class { constructor() { this.models = { generateContentStream: next }; } } };
  return realLoad.call(this, request, parent, isMain);
};
const { createLLM, LENGTH_CUT_NOTE } = require('../src/llm');

const chunk = (text, finish) => ({ choices: [{ delta: { content: text }, finish_reason: finish || null }] });
const httpError = (status, message) => Object.assign(new Error(message), { status });
const run = (settings, steps, params = {}) => {
  calls = [];
  script = steps;
  return createLLM(settings).stream({ system: 's', turns: [{ role: 'user', text: 'q' }], onToken: () => {}, ...params });
};
const openai = { provider: 'openai', apiKeys: { openai: 'k' }, models: { openai: { fast: 'gpt-4o-mini' } } };
const gemini = { provider: 'gemini', apiKeys: { gemini: 'k' }, models: {} };

test('an answer that is empty at the length limit is asked once more with more room', async () => {
  const text = await run(openai, [[chunk('', 'length')], [chunk('whole', 'stop')]]);
  assert.equal(text, 'whole');
  assert.equal(calls.length, 2);
  assert.ok(calls[1].max_tokens > calls[0].max_tokens);
});

test('a cut answer is replaced by the whole one', async () => {
  let shown = '';
  const text = await run(openai, [[chunk('half', 'length')], [chunk('half and the rest', 'stop')]],
    { onToken: (t) => { shown += t; }, onRestart: () => { shown = ''; } });
  assert.equal(text, 'half and the rest');
  assert.equal(shown, 'half and the rest');
});

test('while cue asks for the whole answer it says so, and every piece is a sign of life', async () => {
  const kinds = [];
  let said = '';
  await run(openai, [[chunk('half', 'length')], [chunk('half and '), chunk('the rest', 'stop')]],
    { onRestart: () => {}, onActivity: (kind) => kinds.push(kind), onAskAgain: ({ message }) => { said = message; } });
  assert.match(said, /asks one more time for the whole answer/);
  assert.ok(kinds.filter((kind) => kind === 'again').length >= 2);
});

test('a cut answer stays when the second request fails, and there is no third', async () => {
  let shown = '';
  const text = await run(openai, [[chunk('half', 'length')], httpError(402, 'no money')],
    { onToken: (t) => { shown += t; }, onRestart: () => { shown = ''; } });
  assert.equal(text, 'half' + LENGTH_CUT_NOTE);
  assert.equal(shown, text);
  assert.equal(calls.length, 2);
});

test('a cut answer that is already long is not paid for a second time', async () => {
  const smart = { ...openai, smart: true, models: { openai: { smart: 'gpt-4o' } } };
  for (const long of ['word '.repeat(1400), '光合作用。'.repeat(280)]) {
    assert.equal(await run(smart, [[chunk(long, 'length')], [chunk('again', 'stop')]], { onRestart: () => {} }), long + LENGTH_CUT_NOTE);
    assert.equal(calls.length, 1);
  }
});

test('the request with more room is the last one: no third request after a refusal or a filter stop', async () => {
  const groq = { provider: 'groq', apiKeys: { groq: 'k' }, models: { groq: { fast: 'openai/gpt-oss-120b' } } };
  await assert.rejects(run(groq, [[chunk('', 'length')], httpError(413, 'Request too large on tokens per minute (TPM): Limit 8000'), [chunk('', 'length')]]), /whole length limit/);
  assert.equal(calls.length, 2);
  const publik = { provider: 'publik', smart: true, apiKeys: { publik: 'k' }, publik: { baseUrl: 'https://publikhq.com/api/v1' }, models: {} };
  await assert.rejects(run(publik, [[chunk('', 'length')], [chunk('', 'content_filter')], [chunk('third', 'stop')]]), /safety filter/);
  assert.equal(calls.length, 2);
});

const busy = () => httpError(429, '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"0.01s"}]}}');

test('Gemini 429: cue waits as long as Google says and asks again, at most 2 times', async () => {
  assert.equal(await run(gemini, [busy(), busy(), [{ text: 'ok', candidates: [{ finishReason: 'STOP' }] }]]), 'ok');
  assert.equal(calls.length, 3);
  await assert.rejects(run(gemini, [busy(), busy(), busy()]), /429/);
  assert.equal(calls.length, 3);
});

test('Gemini 429 with a long wait is not repeated', async () => {
  await assert.rejects(run(gemini, [httpError(429, '"retryDelay":"38s"')]), /Wait about 38s/);
  assert.equal(calls.length, 1);
});

test('a Claude 5 model gets room to think, an older Claude keeps the plain cap', async () => {
  const claude = (model) => ({ provider: 'anthropic', apiKeys: { anthropic: 'k' }, models: { anthropic: { fast: model } } });
  const answer = () => [{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } }, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' }];
  await run(claude('claude-sonnet-5-6'), [answer()]);
  assert.equal(calls[0].max_tokens, 700 + 2048);
  await run(claude('claude-haiku-4-5-20251001'), [answer()]);
  assert.equal(calls[0].max_tokens, 700);
});

test('the Smart Claude model that Anthropic closed on Nov 30 2026 is replaced, also in saved settings', () => {
  const model = (smart) => createLLM({ provider: 'anthropic', smart: true, apiKeys: { anthropic: 'k' }, models: { anthropic: { smart } } }).model;
  for (const closed of ['claude-sonnet-4-5-20250929', 'claude-sonnet-4-5', 'claude-sonnet-4-20250514', 'claude-opus-4-1-20250805']) assert.equal(model(closed), 'claude-sonnet-5-6');
  for (const live of ['claude-sonnet-4-6', 'claude-opus-4-5-20251101', 'claude-opus-4-8', 'claude-haiku-4-5-20251001', 'claude-opus-5-6']) assert.equal(model(live), live);
});

test("Google's 400 text is a plain sentence", async () => {
  const raw = '{"error":{"code":400,"message":"User location is not supported for the API use.","status":"FAILED_PRECONDITION"}}';
  await assert.rejects(run(gemini, [httpError(400, raw)]), { message: 'Google does not offer the Gemini API in your country or region. Choose another provider in Settings.' });
  const other = '{"error":{"code":400,"message":"Request payload size exceeds the limit","status":"INVALID_ARGUMENT"}}';
  await assert.rejects(run(gemini, [httpError(400, other)]), { message: 'Google did not accept this request: Request payload size exceeds the limit.' });
});

test('gpt-5 behind an own name: after the server names max_completion_tokens it also gets room to think', async () => {
  const custom = { provider: 'custom', apiKeys: {}, baseUrl: 'http://own.test/v1', models: { custom: { fast: 'team-assistant' } } };
  const refusal = httpError(400, "Unsupported parameter: 'max_tokens' is not supported with this model.");
  await run(custom, [refusal, [chunk('ok', 'stop')]]);
  assert.equal(calls[1].max_completion_tokens, 700 + 2048);
  await run(custom, [[chunk('ok', 'stop')]]);
  assert.equal(calls[0].max_completion_tokens, 700 + 2048);
});

test('Linux: Start session opens no screen-share dialog', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  const fn = src.slice(src.indexOf('  async function startSystemAudio()'), src.indexOf('  // Meeting audio on or off.'));
  let asked = 0;
  let said = '';
  const context = {
    isMac: false, isLinux: true, settings: {}, cue: { platform: 'linux', log() {} }, sysStream: null, sysStarting: false,
    showStatus: (m) => { said = m; }, navigator: { mediaDevices: { getDisplayMedia: async () => { asked += 1; return { getVideoTracks: () => [], getAudioTracks: () => [], getTracks: () => [] }; } } }
  };
  await vm.runInNewContext(`(async () => { ${fn}; await startSystemAudio(); })()`, context);
  assert.equal(asked, 0);
  assert.match(said, /cue hears your microphone only/);
});
