'use strict';
// The rest of the public behaviour of the eye contact controller, as written in
// docs/eye-contact/APP.md, the README and the named constants. Real child process, real time.
const test = require('node:test');
const assert = require('node:assert');
const { session, sleep, until, status, alive, CAMERAS } = require('./eye-contact-standin');

const ADVICE = {
  too_dark: 'Eye contact is paused: it is too dark. Try adding a light in front of you.',
  backlit: 'Eye contact is paused: the light behind you is too bright. Try moving it in front of you.',
  glasses_glare: 'Eye contact is paused: glare on your glasses. Try moving the light to the side.',
  too_far: 'Eye contact is paused: you are too far from the camera. Try sitting closer.',
  face_turned: 'Eye contact is paused: your face is turned away. Try facing the camera.',
  no_face: 'Eye contact is paused: it cannot see your face. Check that you are in the camera frame.',
};
const LIMIT = 65536;
const within = (value, low, high, what) => assert.ok(value >= low && value <= high, `${what}: ${value} ms, wanted ${low} to ${high}`);
const startOf = (engine) => engine.got.find((m) => m.cmd === 'start');
const gone = async (engine, ms = 30000) => { await until(() => engine.closed && !alive(engine.pid), 'the engine to be gone', ms); return engine.closed; };
const running = async (t, options) => (await session(t, options)).running();

// A status line of exactly `length` characters before its newline.
function padded(length, more) {
  const bare = JSON.stringify(status({ ...more, pad: '' }));
  const line = JSON.stringify(status({ ...more, pad: 'x'.repeat(length - bare.length) }));
  assert.strictEqual(line.length, length);
  return line;
}

test('eye contact behaviour', { concurrency: 12 }, async (t) => {
  const all = [];
  const it = (name, fn) => all.push(t.test(name, fn));

  it('the start command asks for the chosen camera at 1280 x 720, 30 fps, virtual sink first', async (t) => {
    const s = await running(t, { settings: { camera: 'c2' } });
    const { camera, width, height, fps, sink } = startOf(s.engine);
    assert.deepStrictEqual({ camera, width, height, fps, sink }, { camera: 'c2', width: 1280, height: 720, fps: 30, sink: 'virtual' });
    assert.deepStrictEqual(s.app.view.cameras, CAMERAS);
    assert.strictEqual(s.app.view.camera, 'c2');
  });

  for (const saved of ['', 'unplugged']) {
    it(`saved camera ${JSON.stringify(saved)} is not there: the first one is used`, async (t) => {
      const s = await running(t, { settings: { camera: saved } });
      assert.strictEqual(startOf(s.engine).camera, 'c1');
      assert.strictEqual(s.app.view.camera, 'c1');
    });
  }

  for (const [code, text] of Object.entries(ADVICE)) {
    it(`advice ${code} reaches the view, once, and clears`, async (t) => {
      const s = await running(t);
      await s.say(status({ advice: code }));
      assert.strictEqual(s.app.view.advice, text);
      assert.strictEqual(s.published.at(-1).view.advice, text);
      const n = s.published.length;
      await s.say(status({ advice: code, fps: 12 }));
      assert.strictEqual(s.published.length, n, 'unchanged advice publishes nothing');
      await s.say(status());
      assert.strictEqual(s.app.view.advice, '');
      assert.strictEqual(s.published.at(-1).view.advice, '');
    });
  }

  it('the view never carries gaze, distance or diagnostics', async (t) => {
    const s = await running(t);
    s.app.setReading(true);
    await s.say(status({ gaze: [33.25, -44.5], distance_mm: 612.75, latency_ms: 17.125, strength: 0.4375, fps: 23.5 }));
    await s.say(status({ advice: 'too_far', gaze: [33.25, -44.5], distance_mm: 612.75 }));
    const everything = JSON.stringify(s.published);
    for (const secret of ['33.25', '44.5', '612.75', '17.125', '0.4375', '23.5']) assert.ok(!everything.includes(`:${secret}`) && !everything.includes(`[${secret}`), secret);
  });

  it(`a line of ${LIMIT} characters is read`, async (t) => {
    const s = await running(t);
    await s.raw(padded(LIMIT, { advice: 'too_dark' }) + '\n');
    await until(() => s.app.view.advice === ADVICE.too_dark, 'the long line', 3000);
  });

  it(`a line of ${LIMIT + 1} characters is not acted on`, async (t) => {
    const s = await running(t);
    await s.raw(padded(LIMIT + 1, { advice: 'too_dark' }) + '\n');
    await sleep(300);
    assert.ok(!s.published.some((p) => p.view.advice === ADVICE.too_dark));
  });

  it('the limit is per line, not per write', async (t) => {
    const s = await running(t);
    const half = LIMIT - 100;
    await s.raw(`${padded(half, { advice: 'backlit' })}\n${padded(half, { advice: 'too_far' })}\n`);
    await until(() => s.app.view.advice === ADVICE.too_far, 'the second line', 3000);
    assert.ok(s.published.some((p) => p.view.advice === ADVICE.backlit), 'the first line too');
  });

  it('a line written in pieces is put together', async (t) => {
    const s = await running(t);
    const line = padded(40000, { advice: 'no_face' }) + '\n';
    await s.raw(line.slice(0, 7));
    await sleep(60);
    await s.raw(line.slice(7, 30000));
    await sleep(60);
    await s.raw(line.slice(30000));
    await until(() => s.app.view.advice === ADVICE.no_face, 'the pieced line', 3000);
  });

  for (const reason of ['not_installed', 'needs_approval', 'busy', 'transport']) {
    it(`virtual camera unavailable (${reason}): the preview is started on the same engine`, async (t) => {
      const s = await running(t);
      await s.say({ ev: 'error', code: 'virtual_unavailable', reason, message: 'x' });
      await until(() => s.engine.got.some((m) => m.cmd === 'start' && m.sink === 'preview'), 'the preview start', 3000);
      assert.strictEqual(s.engines.length, 1);
    });
  }

  it('a quiet preview stops the session and is not restarted', async (t) => {
    const s = await running(t);
    await s.say({ ev: 'error', code: 'virtual_unavailable', reason: 'not_installed', message: 'x' });
    await until(() => s.engine.got.some((m) => m.sink === 'preview'), 'the preview start');
    const last = await s.say(status());
    within((await gone(s.engine)) - last, 3700, 6500, 'stopped after');
    await sleep(3500);
    assert.strictEqual(s.engines.length, 1);
    assert.strictEqual(s.app.view.phase, 'preview-stopped');
  });

  it('virtual output that goes quiet is restarted after the status deadline', async (t) => {
    const s = await running(t);
    const last = await s.say(status());
    within((await gone(s.engine)) - last, 3700, 6500, 'stopped after');
    await s.started(2);
  });

  for (const state of ['waiting', 'viewer_unknown']) {
    it(`${state} heartbeats keep the engine, and their end is a stall`, async (t) => {
      const s = await running(t);
      let last;
      for (let i = 0; i < 7; i++) { last = await s.say({ ev: 'status', state }, 1000); }
      assert.strictEqual(s.engines.length, 1);
      assert.ok(alive(s.engine.pid) && !s.engine.closed);
      assert.strictEqual(s.app.view.phase, state);
      within((await gone(s.engine)) - last, 3700, 6500, 'stopped after');
      await s.started(2);
    });
  }

  it('starting brings back the startup deadline', async (t) => {
    const s = await running(t);
    await s.say({ ev: 'status', state: 'waiting' });
    const at = await s.say({ ev: 'status', state: 'starting' });
    await sleep(8000);
    assert.ok(alive(s.engine.pid) && !s.engine.closed, 'not stopped by the status deadline');
    assert.strictEqual(s.app.view.phase, 'starting');
    within((await gone(s.engine)) - at, 19500, 23000, 'stopped after');
  });

  it('an engine that never sends a status gets the startup deadline and two restarts', async (t) => {
    const s = await session(t);
    s.on();
    const boots = [];
    for (let n = 1; n <= 3; n++) {
      const engine = await s.started(n);
      const closed = await gone(engine);
      within(closed - startOf(engine).t, 19000, 23000, `engine ${n} stopped after`);
      boots.push({ booted: engine.booted, closed });
    }
    within(boots[1].booted - boots[0].closed, 600, 2000, 'wait before the first restart');
    within(boots[2].booted - boots[1].closed, 1600, 3200, 'wait before the second restart');
    await sleep(5000);
    assert.strictEqual(s.engines.length, 3);
    assert.strictEqual(s.app.view.phase, 'crashed');
  });

  it('after a crash: two restarts, about 1 s and 2 s later, then no more', async (t) => {
    const s = await running(t);
    for (const [n, low, high] of [[2, 700, 1700], [3, 1600, 2900]]) {
      const old = s.engine;
      s.exit(old);
      const closed = await gone(old);
      const next = await s.started(n);
      within(next.booted - closed, low, high, `wait before engine ${n}`);
      await s.say(status());
    }
    s.exit();
    await sleep(6000);
    assert.strictEqual(s.engines.length, 3);
    assert.strictEqual(s.app.view.phase, 'crashed');
  });

  it('stop without an engine resolves at once', async (t) => {
    const s = await session(t);
    const at = Date.now();
    await s.app.stop();
    await s.app.stop();
    within(Date.now() - at, 0, 300, 'resolved after');
    assert.strictEqual(s.app.view.phase, 'off');
    assert.strictEqual(s.engines.length, 0);
  });

  it('stop sends stop and resolves only when the engine is gone', async (t) => {
    const s = await running(t);
    const at = Date.now();
    await Promise.all([s.app.stop(), s.app.stop()]);
    within(Date.now() - at, 0, 1200, 'resolved after');
    assert.ok(!alive(s.engine.pid));
    assert.ok(s.engine.got.some((m) => m.cmd === 'stop'));
    assert.strictEqual(s.app.view.phase, 'off');
  });

  for (const [name, options, low, high] of [
    ['ignores the stop command', { ignoreStop: true }, 1350, 2900],
    ['ignores the stop command and the polite signal', { ignoreStop: true, ignoreTerm: true }, 1350, 3900],
  ]) {
    it(`an engine that ${name} is terminated`, async (t) => {
      const s = await running(t, options);
      const at = Date.now();
      await s.app.stop();
      within(Date.now() - at, low, high, 'resolved after');
      await until(() => !alive(s.engine.pid), 'the process to be gone', 300);
      assert.strictEqual(s.app.view.phase, 'off');
    });
  }

  it('stop after the engine already exited resolves at once and nothing restarts', async (t) => {
    const s = await running(t);
    s.exit();
    await gone(s.engine);
    await sleep(100);
    const at = Date.now();
    await s.app.stop();
    within(Date.now() - at, 0, 300, 'resolved after');
    await sleep(3000);
    assert.strictEqual(s.engines.length, 1);
    assert.strictEqual(s.app.view.phase, 'off');
  });

  it('where eye contact is not supported nothing starts', async (t) => {
    const s = await session(t);
    const { EyeContact } = require('../src/eye-contact');
    const published = [];
    const app = new EyeContact({ helper: s.app.helper, supported: false, env: process.env, publish: (v) => published.push(v) });
    app.configure(s.wanted);
    await sleep(500);
    assert.strictEqual(app.view.phase, 'unavailable');
    assert.strictEqual(s.engines.length, 0);
    await app.stop();
  });

  await Promise.all(all);
});
