'use strict';
// The built engine's newline JSON protocol (docs/eye-contact/PLAN.md and APP.md), as far as it goes
// without opening a camera or a window. Set CUE_EYE_BIN. Every run has a time limit.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// A scratch HOME for every engine this file starts (EC-41 keeps a cache there).
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-home-'));
const scratchHome = process.env.HOME;
process.on('exit', () => fs.rmSync(scratchHome, { recursive: true, force: true }));

const emptyModels = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-models-'));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const bin = process.env.CUE_EYE_BIN;
const skip = !bin && 'set CUE_EYE_BIN';
const MODELS = path.join(__dirname, '..', 'native', 'eye-contact', 'models');
const start = (more = {}) => ({ cmd: 'start', camera: 'no such camera', width: 1280, height: 720, fps: 30, sink: 'virtual', ...more });

// Writes all lines, then stop and the end of input, as the app does.
function talk(lines, { models = MODELS, env = {} } = {}) {
  const input = [...lines, { cmd: 'stop' }].map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n');
  const got = spawnSync(bin, [], {
    input: `${input}\n`, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL',
    env: { ...process.env, CUE_EYE_MODELS: models, ...env },
  });
  assert.equal(got.signal, null, `hung or crashed: ${got.stdout} ${got.stderr}`);
  assert.equal(got.status, 0, got.stderr);
  return got.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('list_cameras answers a list of ids and names', { skip }, () => {
  const events = talk([{ cmd: 'list_cameras' }]);
  assert.equal(events.length, 1, JSON.stringify(events));
  assert.equal(events[0].ev, 'cameras');
  for (const item of events[0].items) {
    assert.ok(typeof item.id === 'string' && item.id.length > 0);
    assert.equal(typeof item.name, 'string');
  }
});

test('set, context in all four states, and stop with nothing running say nothing', { skip }, () => {
  const quiet = [{ cmd: 'stop' }, { cmd: 'set', enabled: true }, { cmd: 'set', enabled: false },
    ...['idle', 'listening', 'asked', 'speaking'].map((state) => ({ cmd: 'context', state }))];
  assert.deepEqual(talk(quiet), []);
});

test('a line that is not a command does not stop the session', { skip }, () => {
  const events = talk(['not json', '{"cmd":"no_such"}', '{"cmd":"context","state":"singing"}', '{}', '', { cmd: 'list_cameras' }]);
  assert.equal(events.at(-1).ev, 'cameras', JSON.stringify(events));
  assert.equal(events.filter((e) => e.ev === 'error').length, events.length - 1, 'nothing but errors before it');
});

test('without a virtual camera the start answers virtual_unavailable and a reason', { skip }, (t) => {
  const events = talk([start(), { cmd: 'list_cameras' }]);
  const error = events.find((e) => e.ev === 'error');
  if (!error) { t.diagnostic(`a virtual camera is installed: ${JSON.stringify(events)}`); return; }
  assert.equal(error.code, 'virtual_unavailable', JSON.stringify(events));
  assert.ok(['not_installed', 'needs_approval', 'busy', 'transport'].includes(error.reason), error.reason);
  assert.ok(error.message.length > 0);
  assert.equal(events.at(-1).ev, 'cameras');
});

for (const [what, command, models] of [
  ['a models folder that is not there', start(), path.join(os.tmpdir(), 'no-such-models')],
  ['an empty models folder', start(), emptyModels()],
  ['no width', start({ width: 0 }), MODELS],
  ['no height', start({ height: 0 }), MODELS],
  ['no frame rate', start({ fps: 0 }), MODELS],
]) {
  test(`start with ${what} answers an error and keeps answering`, { skip }, () => {
    const events = talk([command, command, { cmd: 'list_cameras' }], { models });
    assert.deepEqual(events.map((e) => e.ev), ['error', 'error', 'cameras'], JSON.stringify(events));
    for (const error of events.slice(0, 2)) {
      assert.equal(error.code, 'start_failed');
      assert.ok(error.message.length > 0);
    }
  });
}
