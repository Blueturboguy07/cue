// Real-time behavior: a new question replaces the answer still streaming,
// Deepgram keeps the words heard while it connects, a passing socket or STT
// error does not end live transcription, and every batch provider is batched.
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { readSource, fnFrom } = require('./source-text');

class FakeWebSocket extends EventEmitter {
  constructor(url) { super(); this.url = url; this.readyState = 0; this.sent = []; FakeWebSocket.last = this; }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.emit('open'); }
}
const wsPath = require.resolve('ws');
require.cache[wsPath] = { id: wsPath, filename: wsPath, loaded: true, exports: FakeWebSocket };
const { DeepgramStreamingSTT, OpenAIRealtimeSTT, isFatalSocketError } = require('../src/stt-streaming');
const { giveUpTimer } = require('../src/give-up');

const mainSrc = readSource('main.js');
const rendererSrc = readSource('renderer/renderer.js');

// ---- streaming STT ----------------------------------------------------------

test('Deepgram: audio heard while connecting is sent once the socket opens', () => {
  const stt = new DeepgramStreamingSTT('key');
  stt.connect();
  const ws = FakeWebSocket.last;
  stt.sendAudio(Buffer.from([1, 2]));
  stt.sendAudio(Buffer.from([3, 4]));
  assert.equal(ws.sent.length, 0);
  ws.open();
  assert.deepEqual(ws.sent.slice(0, 2).map((b) => [...b]), [[1, 2], [3, 4]]);
  stt.disconnect();
});

test('Deepgram: the connect buffer is bounded and dropped on disconnect', () => {
  const stt = new DeepgramStreamingSTT('key');
  for (let i = 0; i < 120; i++) stt.sendAudio(Buffer.alloc(3200));
  assert.equal(stt._pendingAudio.length, 50, '~5 s of 100 ms chunks');
  stt.disconnect();
  assert.equal(stt._pendingAudio.length, 0);
  stt.sendAudio(Buffer.alloc(3200));
  assert.equal(stt._pendingAudio.length, 0, 'nothing is held after a stop');
});

test('a rejected key is fatal; a per-request server error or a socket blip is not', () => {
  assert.equal(isFatalSocketError('Unexpected server response: 401'), true);
  assert.equal(isFatalSocketError('Incorrect API key provided', 'invalid_api_key'), true);
  assert.equal(isFatalSocketError('read ECONNRESET'), false);
  const errors = [];
  const stt = new OpenAIRealtimeSTT('key', { onError: (e) => errors.push(e) });
  stt._handleEvent({ type: 'error', error: { message: 'Error committing input audio buffer: buffer too small', code: 'input_audio_buffer_commit_empty' } });
  stt._handleEvent({ type: 'error', error: { message: 'Incorrect API key provided', code: 'invalid_api_key' } });
  assert.deepEqual(errors.map((e) => e.fatal), [false, true]);
});

test('main.js falls back to batch only on a fatal streaming error', () => {
  const init = fnFrom(mainSrc, 'function initStreamingSTT() {');
  assert.match(init, /if \(err\.fatal === false\) return;\n\s+const batchFallbackAvailable/);
});

// ---- batch STT --------------------------------------------------------------

test('main.js: an own-key transcription blip keeps listening; a rejected key stops it', () => {
  const notices = [];
  const ctx = vm.createContext({
    sttDisabled: false, ownSttNoticeAt: 0, publik: { PUBLIK_PROVIDER: 'publik' },
    send: (ch, p) => { if (ch === 'status') notices.push(p.message); },
    recordEvent: () => {}, console: { log: () => {} }, Date
  });
  vm.runInContext(fnFrom(mainSrc, 'function handleSttError(err, settings) {') + '\nthis.handle = handleSttError;', ctx);
  ctx.handle({ provider: 'groq', status: 503, message: 'Service unavailable.' });
  ctx.handle({ provider: 'groq', message: 'fetch failed' });
  assert.equal(ctx.sttDisabled, false);
  assert.equal(notices.length, 1, 'one notice per 30 s, not one per utterance');
  ctx.handle({ provider: 'groq', status: 401, message: 'Invalid API Key' });
  assert.equal(ctx.sttDisabled, true);
  assert.match(notices[1], /Transcription off/);
});

test('main.js: takeHeldAudio keeps the last sentence at Stop for every provider, not only publik', () => {
  const take = fnFrom(mainSrc, 'function takeHeldAudio() {');
  assert.match(take, /if \(!stt\.available \|\| sttDisabled\) return null;/);
  assert.doesNotMatch(take, /PUBLIK_PROVIDER/);
});

// ---- answers ----------------------------------------------------------------

test('giveUpTimer.cancel aborts the request and rejects `expired` at once', async () => {
  const timers = { setTimeout: () => 1, clearTimeout: () => {} };
  const guard = giveUpTimer(25000, 'timed out', timers);
  guard.cancel('superseded');
  assert.equal(guard.signal.aborted, true);
  await assert.rejects(guard.expired, /superseded/);
});

test('main.js: a new question replaces the answer in flight instead of being dropped', () => {
  const run = fnFrom(mainSrc, 'async function runFeature(mode, userText) {');
  assert.doesNotMatch(run, /if \(state\.busy\) return;/);
  assert.match(run, /supersedeActiveRun\(\);/);
  assert.match(run, /run\.guard = guard;/);
  // The replaced run sends nothing more: no done, no error, no busy reset.
  assert.match(run, /if \(!live\(\)\) return;\n\s+send\('llm:done', \{\}\);/);
  assert.match(run, /\} catch \(e\) \{\n\s+if \(!live\(\)\) return;/);
  assert.match(run, /if \(activeRun === run\) \{\n\s+activeRun = null;\n\s+state\.busy = false;/);
  const supersede = fnFrom(mainSrc, 'function supersedeActiveRun() {');
  assert.match(supersede, /old\.cancel\(\);\n\s+send\('llm:done', \{ superseded: true \}\);/);
});

test('renderer: asking while an answer streams is sent, not ignored', () => {
  const runMode = fnFrom(rendererSrc, '  function runMode(mode, text) {');
  assert.doesNotMatch(runMode, /if \(busy\) return;/);
  assert.match(runMode, /cue\.ask\(/);
});
