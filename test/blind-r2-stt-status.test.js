// Blind test r2 #44 / r2b #11: after "Transcription stopped: Your publik balance is too low" the header kept
// "TRANSCRIPTION RUNNING" and the green dot for minutes. Every place that stops transcription for good while
// the session goes on now tells the renderer, and the header says "Transcription stopped".
const assert = require('node:assert/strict');
const test = require('node:test');
const { readSource } = require('./source-text');

const main = readSource('main.js');
const renderer = readSource('renderer/renderer.js');

test('main: no bare "sttDisabled = true" outside the helper and the local-whisper error path', () => {
  const bare = main.split('\n').filter((l) => /sttDisabled = true/.test(l));
  assert.equal(bare.length, 2, bare.join('\n')); // the helper itself + local whisper (it sends its own error)
  assert.match(main, /function stopTranscriptionForGood\(\) \{\n  sttDisabled = true;\n  if \(state\.capturing\) send\('stt:status', \{ provider: 'cloud', status: 'stopped' \}\);/);
  assert.equal((main.match(/stopTranscriptionForGood\(\)/g) || []).length, 5); // definition + 4 callers
  assert.match(main, /if \(sttDisabled && state\.capturing\) send\('stt:status', \{ provider: 'cloud', status: 'resumed' \}\);/);
});

test('renderer: "stopped" shows "Transcription stopped" and turns the dot off; "resumed" shows running again', () => {
  assert.match(renderer, /stopped: 'Transcription stopped',/);
  assert.match(renderer, /if \(status === 'stopped'\) \{ setSttState\('stopped'\); setLiveDotState\('off'\); \}/);
  assert.match(renderer, /if \(status === 'resumed' && sttState === 'stopped'\) \{ setSttState\('batch'\);/);
});

// Blind test r2 #20: after a switch to Local the running session kept the old route until End and Start
// session, and the low-balance message did not name Local.
test('a Local/cloud switch in Settings applies at once, in line with Start/End session', () => {
  const save = main.slice(main.indexOf("ipcMain.handle('settings:set'"), main.indexOf('\n});\n', main.indexOf("ipcMain.handle('settings:set'")));
  assert.match(save, /if \(state\.capturing && sttRouteOf\(before\) !== sttRouteOf\(next\)\) \{\n    captureTransition = captureTransition\.catch\(\(\) => state\.capturing\)\n      \.then\(\(\) => switchSttRoute\(\)\)/);
  const fn = main.slice(main.indexOf('async function switchSttRoute()'), main.indexOf('\n}\n', main.indexOf('async function switchSttRoute()')));
  // Local starts before the cloud route stops, so a failed start keeps the session transcribing.
  assert.ok(fn.indexOf('await startLocalWhisper(settings)') < fn.indexOf('stopFlushLoop()'));
  assert.ok(!/setCapturing\(/.test(fn), 'the microphone and meeting audio keep running');
  const sttRouteOf = new Function(`${main.slice(main.indexOf('function sttRouteOf('), main.indexOf('\n', main.indexOf('function sttRouteOf(')))}; return sttRouteOf;`)();
  assert.equal(sttRouteOf({ sttProvider: 'local' }), 'local');
  assert.equal(sttRouteOf({ sttProvider: 'auto' }), 'cloud');
  assert.equal(sttRouteOf({}), 'cloud');
});

test('the publik "Transcription stopped" message names Local when this computer has the runtime', () => {
  assert.match(main, /message: `Transcription stopped: \$\{err\.message\}\$\{localSttHint\(\)\}`/);
  assert.match(main, /return available \? ' Or pick Local in Settings › Audio: it runs on this computer and does not use your balance\.' : '';/);
});
