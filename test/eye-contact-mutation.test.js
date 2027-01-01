// Cases found by mutating src/eye-contact.js: written rules, or what the view names plainly promise.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { EyeContact } = require('../src/eye-contact');
const { session, sleep, until, status, alive, CAMERAS } = require('./eye-contact-standin');

test('EC-39 before any status line nothing is suggested', () => {
  const app = new EyeContact({ helper: '', supported: true, publish: () => {}, env: {} });
  assert.strictEqual(app.view.suggestMove, false);
  assert.strictEqual(app.view.retrying, false);
  assert.strictEqual(app.view.phase, 'off');
});

test('EC-38 a status deadline that falls inside the fade does not cut the fade', async (t) => {
  const s = await (await session(t)).running();
  const engine = s.engine;
  const last = await s.say(status());
  // The status deadline is 4 s after the last line: switch off shortly before it.
  await sleep(last + 3880 - Date.now());
  const off = Date.now();
  assert.strictEqual(s.app.view.phase, 'running', 'switched off too late to test anything');
  s.off();
  await until(() => engine.got.some((m) => m.cmd === 'stop'), 'the stop command');
  const after = engine.got.find((m) => m.cmd === 'stop').t - off;
  assert.ok(after >= 230, `stop came ${after} ms after the switch, before T + 250 ms`);
  assert.strictEqual(s.app.view.phase, 'off');
});

for (const ignoreTerm of [false, true]) {
  test(`stop: a child that ignores the stop command${ignoreTerm ? ' and SIGTERM' : ''} is gone within 3 s`, async (t) => {
    const s = await (await session(t, { ignoreStop: true, ignoreTerm })).running();
    const { pid } = s.engine;
    const from = Date.now();
    const stopped = s.app.stop();
    await until(() => !alive(pid), 'the child to be gone', 3000);
    await stopped;
    assert.ok(Date.now() - from <= 3000, `stop took ${Date.now() - from} ms`);
  });
}

test('stop: a child that stops by itself within 500 ms is not force-killed', async (t) => {
  const s = await (await session(t, { slowStop: 500 })).running();
  const engine = s.engine;
  await s.app.stop();
  await until(() => !alive(engine.pid), 'the child to be gone', 3000);
  await sleep(50);
  assert.ok(engine.left, 'it was killed before it had finished stopping');
});

test('camera id: an ordinary id of 200 characters arrives unchanged', async (t) => {
  const id = 'u'.repeat(200);
  const s = await (await session(t, { cameras: [{ id: 'c1', name: 'One' }, { id, name: 'Two' }], settings: { camera: id } })).running();
  assert.strictEqual(s.engine.got.find((m) => m.cmd === 'start').camera, id);
  assert.strictEqual(s.app.view.camera, id);
});

test('camera id: a saved id of 100,000 characters does not crash or block', async (t) => {
  const s = await session(t, { settings: { camera: 'x'.repeat(100000) } });
  const from = Date.now();
  await s.running();
  assert.ok(Date.now() - from < 5000, `it took ${Date.now() - from} ms`);
  assert.strictEqual(s.engine.got.find((m) => m.cmd === 'start').camera, 'c1');
});

test('the first starting view shows no suggestion and no pending retry', async (t) => {
  const s = await session(t);
  s.on();
  await s.started();
  const first = s.published.find(({ view }) => view.phase === 'starting').view;
  assert.strictEqual(first.suggestMove, false);
  assert.strictEqual(first.retrying, false);
});

test('a platform without eye contact stays unavailable and starts no helper', async () => {
  const app = new EyeContact({ helper: process.execPath, supported: false, publish: () => {}, env: {} });
  app.configure({ enabled: true, camera: '' });
  await sleep(200);
  const { phase, virtual, retrying } = app.view;
  await app.stop();
  assert.deepStrictEqual({ phase, virtual, retrying }, { phase: 'unavailable', virtual: 'unavailable', retrying: false });
});

test('context goes out about every two seconds while nothing changes', async (t) => {
  const s = await (await session(t)).running();
  const from = Date.now();
  for (let i = 0; i < 6; i++) { await sleep(1000); await s.say(status()); }
  const sent = s.engine.got.filter((m) => m.cmd === 'context' && m.t >= from).map((m) => m.t);
  assert.ok(sent.length >= 2 && sent.length <= 4, `${sent.length} context lines in ${Date.now() - from} ms`);
  for (let i = 1; i < sent.length; i++) {
    const gap = sent[i] - sent[i - 1];
    assert.ok(gap > 1500 && gap < 2600, `gap of ${gap} ms`);
  }
});

test('a helper that never answers while starting is restarted', async (t) => {
  const s = await session(t, { mute: true });
  s.on();
  await until(() => s.engines.length >= 2, 'a second helper', 30000);
  assert.ok(s.engines[1].booted - s.engines[0].booted > 5000, 'restarted before it had time to start');
});

test('the preview fallback gets the startup time, not the status time', async (t) => {
  const s = await (await session(t)).running();
  await s.say({ ev: 'error', code: 'virtual_unavailable', reason: 'busy' });
  await until(() => s.engine.got.filter((m) => m.cmd === 'start').length === 2, 'the preview start');
  await sleep(6000);
  assert.strictEqual(s.engines.length, 1, 'restarted while the preview was still starting');
  await s.say(status());
  assert.strictEqual(s.app.view.phase, 'running');
});

test('a helper that cannot be run counts as a failed start and is tried again', async (t) => {
  const s = await session(t);
  fs.chmodSync(s.app.helper, 0o644);
  s.on();
  await until(() => s.app.view.phase === 'crashed', 'crashed', 5000);
  assert.strictEqual(s.app.view.retrying, true);
});

test('a line that is the JSON value null is ignored', async (t) => {
  const s = await (await session(t)).running();
  await s.raw('null\n');
  await sleep(100);
  await s.say(status({ advice: 'too_dark' }));
  assert.strictEqual(s.app.view.phase, 'paused');
});

test('lines after a fatal error in the same write are ignored', async (t) => {
  const s = await (await session(t)).running();
  await s.raw(JSON.stringify({ ev: 'error', code: 'capture_ended' }) + '\n' + JSON.stringify(status()) + '\n');
  await sleep(300);
  assert.strictEqual(s.app.view.phase, 'camera-error');
});

test('a second camera list does not start the camera again', async (t) => {
  const s = await (await session(t)).running();
  await s.say({ ev: 'cameras', items: CAMERAS }, 300);
  assert.strictEqual(s.engine.got.filter((m) => m.cmd === 'start').length, 1);
  assert.strictEqual(s.app.view.phase, 'running');
});

// The stand-in gets this list in one environment variable, which Linux caps at 131072 bytes. About 100 KB stays
// under that and is still more than one 65536 byte pipe read.
test('camera names split across reads arrive unchanged', async (t) => {
  const cameras = Array.from({ length: 210 }, (_, i) => ({ id: `c${i}`, name: '\u20ac'.repeat(150) }));
  const s = await (await session(t, { cameras, settings: { camera: 'c0' } })).running();
  const bytes = Buffer.byteLength(JSON.stringify(cameras));
  assert.ok(bytes > 90000 && bytes < 120000, `the list is ${bytes} bytes`);
  assert.strictEqual(s.app.view.cameras.length, 210);
  assert.deepStrictEqual(s.app.view.cameras.filter((c) => c.name !== '\u20ac'.repeat(150)).map((c) => c.id), []);
});

test('a camera list with broken entries does not crash the app', async (t) => {
  const cameras = [null, 7, { id: 'no-name' }, { name: 'no id' }, { id: 'n', name: 5 }, { id: 'c1', name: 'One' }];
  const s = await (await session(t, { cameras })).running();
  assert.strictEqual(s.engine.got.find((m) => m.cmd === 'start').camera, 'c1');
});

test('camera id: a one character id is an ordinary id', async (t) => {
  const s = await (await session(t, { cameras: [{ id: 'c1', name: 'One' }, { id: '0', name: 'Zero' }], settings: { camera: '0' } })).running();
  assert.strictEqual(s.engine.got.find((m) => m.cmd === 'start').camera, '0');
});

test('a helper that is not there leaves eye contact unavailable, not crashed', async () => {
  const app = new EyeContact({ helper: '/nowhere/cue-eye', supported: true, publish: () => {}, env: {} });
  app.configure({ enabled: true, camera: '' });
  await sleep(200);
  const { phase, virtual, retrying } = app.view;
  await app.stop();
  assert.deepStrictEqual({ phase, virtual, retrying }, { phase: 'unavailable', virtual: 'unavailable', retrying: false });
});

test('no camera at all is a camera error, and stays one', async (t) => {
  const s = await session(t, { cameras: [] });
  s.on();
  await until(() => s.app.view.phase === 'camera-error', 'camera error');
  await sleep(1500);
  assert.strictEqual(s.app.view.retrying, false);
  assert.strictEqual(s.app.view.phase, 'camera-error');
  assert.strictEqual(s.engines.length, 1);
});

for (const code of ['camera_list', 'start_failed', 'capture_ended']) {
  test(`the engine error ${code} is a camera error that no old timer turns into a crash`, async (t) => {
    const s = await (await session(t)).running();
    await s.say({ ev: 'error', code }, 200);
    assert.strictEqual(s.app.view.phase, 'camera-error');
    assert.strictEqual(s.app.view.retrying, false);
    if (code !== 'capture_ended') return;
    await sleep(4600);
    assert.strictEqual(s.app.view.phase, 'camera-error');
    assert.strictEqual(s.engines.length, 1);
  });
}

for (const state of ['waiting', 'viewer_unknown']) {
  test(`an engine that says it is starting again after ${state} gets the startup time`, async (t) => {
    const s = await (await session(t)).running();
    await s.say({ ev: 'status', state });
    assert.strictEqual(s.app.view.phase, state);
    await s.say({ ev: 'status', state: 'starting' });
    assert.strictEqual(s.app.view.phase, 'starting');
    await sleep(5000);
    assert.strictEqual(s.app.view.phase, 'starting');
    assert.strictEqual(s.engines.length, 1);
  });
}

test('two camera changes in a row start one engine, with the last camera', async (t) => {
  const s = await (await session(t)).running();
  s.app.configure({ ...s.app.settings, camera: 'first' });
  s.app.configure({ ...s.app.settings, camera: 'second' });
  await until(() => s.engines.length === 2, 'the new engine');
  await s.started(2);
  await sleep(500);
  assert.strictEqual(s.engines.length, 2);
});

test('the preview fallback never says the virtual camera is available', async (t) => {
  const s = await (await session(t)).running();
  await s.say({ ev: 'error', code: 'virtual_unavailable' }, 200);
  await s.say(status());
  assert.strictEqual(s.app.view.phase, 'running');
  assert.strictEqual(s.app.view.virtual, 'unavailable');
});

test('a crash does not show the switch as off, restarts after about a second, and off ends the retrying', async (t) => {
  const s = await (await session(t)).running();
  const before = s.published.length;
  const t0 = Date.now();
  s.exit();
  await until(() => s.app.view.phase === 'crashed', 'crashed');
  assert.strictEqual(s.app.view.retrying, true);
  await until(() => s.engines.length === 2, 'the restart');
  const waited = s.engines[1].booted - t0;
  assert.ok(waited >= 900 && waited < 2500, `restarted after ${waited} ms`);
  assert.deepStrictEqual(s.published.slice(before).filter((p) => p.view.phase === 'off'), []);
  await s.started(2);
  s.exit();
  await until(() => s.app.view.phase === 'crashed', 'crashed again');
  s.off({ fade: false });
  await sleep(100);
  assert.strictEqual(s.app.view.retrying, false);
  assert.strictEqual(s.app.view.phase, 'off');
});

test('off and on again while a hung engine is being stopped starts one engine, not two', async (t) => {
  const s = await (await session(t, { ignoreStop: true })).running();
  await until(() => s.app.view.phase === 'crashed', 'crashed');
  await sleep(100);
  s.off({ fade: false });
  s.on();
  await until(() => s.engines.length === 2, 'the new engine', 10000);
  await s.started(2);
  await s.say(status());
  await sleep(3000);
  await s.say(status());
  assert.strictEqual(s.engines.length, 2);
  assert.strictEqual(s.app.view.phase, 'running');
});
