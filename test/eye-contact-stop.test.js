'use strict';
// EC-38, fade then stop: generated sequences of on, off, quit, engine error, engine exit, engine hang and
// camera changes,
// driven through the public surface of EyeContact against a stand-in engine that is a real child process.
// Times are real. Fixed seed. EC38_SEED, EC38_CASES and EC38_ONLY replay a case.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EyeContact } = require('../src/eye-contact');

const SEED = Number(process.env.EC38_SEED || 20261231);
const CASES = Number(process.env.EC38_CASES || 96);
const PARALLEL = 4;
const F = 250;
const KILL = 1500;
const EARLY = 15; // a timer may seem this much early on the millisecond clock
const LATE = 150; // the most a loaded machine may add

const ENGINE = `#!${process.execPath}
'use strict';
const fs = require('fs');
const path = require('path');
const dir = process.env.EC38_LOG;
const log = path.join(dir, 'engine-' + process.pid + '.log');
const note = (kind, data) => fs.appendFileSync(log, JSON.stringify({ t: Date.now(), kind, data }) + '\\n');
let muted = false, hung = false, started = false, advice = 'ok', gaze = [0, 0], state = '', text = '';
const send = (o) => { try { process.stdout.write(JSON.stringify(o) + '\\n'); } catch {} };
process.stdout.on('error', () => {});
process.on('exit', () => note('exit'));
const bye = () => { if (!hung) process.exit(0); };
note('boot');
process.stdin.on('data', (chunk) => {
  text += chunk;
  let at;
  while ((at = text.indexOf('\\n')) >= 0) {
    const line = text.slice(0, at);
    text = text.slice(at + 1);
    let m;
    try { m = JSON.parse(line); } catch { note('garbage', line); continue; }
    note('line', m);
    if (m.cmd === 'list_cameras') send({ ev: 'cameras', items: [{ id: 'c1', name: 'One' }, { id: 'c2', name: 'Two' }] });
    if (m.cmd === 'start') { started = true; status(); }
    if (m.cmd === 'stop') bye();
  }
});
process.stdin.on('end', () => { note('eof'); bye(); });
function status() { if (started && !muted && !process.env.EC38_MUTE) send(state ? { ev: 'status', state } : { ev: 'status', advice, gaze }); }
setInterval(status, 100);
const ctl = path.join(dir, 'ctl-' + process.pid);
setInterval(() => {
  let what;
  try { what = fs.readFileSync(ctl, 'utf8'); fs.unlinkSync(ctl); } catch { return; }
  note('did', what);
  if (what === 'pause') { advice = 'too_dark'; status(); }
  if (what === 'error') send({ ev: 'error', code: 'boom' });
  if (what === 'exit') process.exit(3);
  if (what === 'hang') hung = true;
  if (what === 'mute') muted = true;
  if (what.startsWith('gaze ')) gaze = JSON.parse(what.slice(5));
  if (what === 'waiting' || what === 'viewer_unknown') { state = what; status(); }
}, 5);
`;

/** Leaves a command for an engine in one step, so that it is never read half written. */
function order(dir, pid, what) {
  fs.writeFileSync(path.join(dir, `next-${pid}`), what);
  fs.renameSync(path.join(dir, `next-${pid}`), path.join(dir, `ctl-${pid}`));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The stand-in lists c1 and c2, so the default ('') means c1 is in use. */
const inUse = (asked) => (asked === 'c2' ? 'c2' : 'c1');
/** EC-38: what the running engine was asked for, or what it uses. */
const sameCamera = (asked, picked) => picked === asked || picked === inUse(asked);

/** A sequence of steps. States: idle (off, or stopped), starting, ready, fading. */
function generate(seed) {
  const r = random(seed);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const steps = [];
  let state = 'idle';
  let used = 0; // time spent inside the current fade, kept well below F
  let paused = false;
  let hung = false;
  let asked = 'c1'; // what the running engine was asked for
  const length = 4 + Math.floor(r() * 9);
  // `stop()` is what the app calls on its way out, so nothing comes after it.
  for (let i = 0; i < length && !(steps.length && steps[steps.length - 1].op === 'stop'); i += 1) {
    if (state === 'idle') {
      const op = pick(['on', 'on', 'on', 'on', 'on', 'off', 'quit']);
      if (op !== 'on') { steps.push({ op, gap: pick([0, 40]) }); continue; }
      const ready = r() < 0.8;
      asked = pick(['c1', '', '', 'c2']);
      steps.push({ op: 'on', ready, camera: asked });
      state = ready ? 'ready' : 'starting';
      paused = false;
      hung = false;
    } else if (state === 'starting') {
      steps.push({ op: pick(['off', 'off', 'quit', 'stop']), gap: pick([0, 40, 400]) });
      state = 'idle';
    } else if (state === 'ready') {
      const op = pick(['off', 'off', 'off', 'off', 'quit', 'pause', 'hang', 'stop', 'on-again']);
      if (op === 'pause') { if (!paused) { steps.push({ op }); paused = true; } continue; }
      if (op === 'hang') { if (!hung) { steps.push({ op }); hung = true; } continue; }
      if (op === 'on-again') { steps.push({ op, gap: 40 }); continue; }
      if (op === 'off') {
        state = 'fading';
        used = 0;
        steps.push({ op, gap: 0 });
      } else {
        state = 'idle';
        steps.push({ op, gap: pick([0, 40, 400]) });
      }
    } else {
      const wait = pick([0, 20, 60, 120]);
      let op = pick(['on', 'on', 'quit', 'error', 'exit', 'off', 'stop', 'expire', 'expire']);
      if (used + wait > 150) op = 'expire';
      if (op === 'expire') {
        steps.push({ op, gap: pick([300, 400, 1800]) }); // beyond T + F
        state = 'idle';
        continue;
      }
      used += wait;
      if (op === 'off') { steps.push({ op: 'off-again', wait }); continue; }
      if (op === 'on') {
        const camera = pick([asked, asked, '', 'c1', 'c2']);
        steps.push({ op: 'back', wait, camera });
        state = 'ready';
        if (!sameCamera(asked, camera)) {
          asked = camera;
          paused = false;
          hung = false;
        }
      } else {
        steps.push({ op, wait, gap: pick([0, 40, 400]) });
        state = 'idle';
      }
    }
  }
  return steps;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function run(steps, coverage) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec38-'));
  const helper = path.join(dir, 'engine');
  fs.writeFileSync(helper, ENGINE, { mode: 0o755 });
  const views = [];
  const history = [];
  const pids = [];
  const gone = new Map();
  let on = false;
  const app = new EyeContact({
    helper,
    supported: true,
    env: { ...process.env, EC38_LOG: dir },
    publish: (v) => views.push({ t: Date.now(), phase: v.phase, on }),
  });
  const scan = () => {
    for (const f of fs.readdirSync(dir)) {
      const m = /^engine-(\d+)\.log$/.exec(f);
      if (m && !pids.includes(Number(m[1]))) pids.push(Number(m[1]));
    }
    for (const pid of pids) if (!gone.has(pid) && !alive(pid)) gone.set(pid, Date.now());
  };
  const watcher = setInterval(scan, 5);
  const lines = (pid) => fs.readFileSync(path.join(dir, `engine-${pid}.log`), 'utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const got = (pid, cmd, enabled) => lines(pid).filter((e) => e.kind === 'line' && e.data.cmd === cmd
    && (enabled === undefined || e.data.enabled === enabled));
  const until = async (what, ok, ms = 6000) => {
    const end = Date.now() + ms;
    for (;;) {
      scan();
      const v = ok();
      if (v) return v;
      if (Date.now() > end) assert.fail(`never happened: ${what}`);
      await sleep(5);
    }
  };
  let camera = 'c1'; // the setting
  let asked = 'c1'; // what the running engine was asked for
  const settings = (enabled) => ({ enabled, camera, display: null, narrow: false });
  const say = (enabled, opts) => {
    on = enabled;
    const t = Date.now();
    history.push({ t, enabled, fade: Boolean(opts) });
    app.configure(settings(enabled), opts);
    if (!enabled) assert.equal(app.view.phase, 'off', 'the phase is off at once');
    return t;
  };
  const tell = (pid, what) => order(dir, pid, what);

  let engines = 0; // engines the rule says must have been started
  let cur = null; // pid of the engine of the latest "on"
  let fade = null; // { T, before }
  const stops = []; // what each engine must have received
  const hung = new Set();

  const stopped = (pid, at, why) => stops.push({ pid, at, why });
  // Switched off before the engine of the last "on" was seen: it may never start. If it does, it is stopped.
  const unstarted = async () => {
    await sleep(500);
    scan();
    if (pids.length >= engines) cur = pids[engines - 1];
    else {
      engines -= 1;
      coverage.neverStarted = (coverage.neverStarted || 0) + 1;
      cur = undefined; // there is no engine for that "on", and a later off must not go looking for one
    }
  };
  const noStopYet = (pid, what) => assert.equal(got(pid, 'stop').length, 0, `no stop before ${what}`);

  try {
    for (const s of steps) {
      coverage[s.op] = (coverage[s.op] || 0) + 1;
      if (s.wait) await sleep(s.wait);
      if (s.op === 'on') {
        camera = s.camera;
        asked = s.camera;
        say(true, { fade: true });
        engines += 1;
        if (s.ready) {
          await until(`engine ${engines} boots`, () => pids.length >= engines);
          cur = pids[engines - 1];
          await until(`phase running, engine ${engines}`, () => app.view.phase === 'running');
        } else {
          cur = null;
        }
      } else if (s.op === 'on-again') {
        say(true, { fade: true });
        await sleep(20);
        noStopYet(cur, 'on while on');
      } else if (s.op === 'pause') {
        tell(cur, 'pause');
        await until('phase paused', () => app.view.phase === 'paused');
      } else if (s.op === 'hang') {
        tell(cur, 'hang');
        await until('the engine hangs', () => lines(cur).some((e) => e.kind === 'did' && e.data === 'hang'));
        hung.add(cur);
      } else if (s.op === 'off' || s.op === 'quit' || s.op === 'stop') {
        const before = app.view.phase;
        const fading = fade !== null;
        const running = !fading && (before === 'running' || before === 'paused');
        let T;
        if (s.op === 'off') T = say(false, { fade: true });
        else if (s.op === 'quit') T = say(false, undefined);
        else { on = false; T = Date.now(); history.push({ t: T, enabled: false }); app.stop(); }
        if (s.op === 'off' && running) {
          coverage.fadeFrom = coverage.fadeFrom || {};
          coverage.fadeFrom[before] = (coverage.fadeFrom[before] || 0) + 1;
          fade = { T, before };
          await until('set enabled false', () => got(cur, 'set', false).some((e) => e.t >= T - EARLY), LATE);
          if (Date.now() - T < F - 60) noStopYet(cur, 'T + F');
        } else if (on === false && (running || fading || cur === null) && engines > 0) {
          if (cur === null) await unstarted();
          if (cur != null && !stops.some((x) => x.pid === cur)) stopped(cur, T, `${s.op} stops at once`);
          fade = null;
        }
      } else if (s.op === 'off-again') {
        say(false, { fade: true });
        await sleep(10);
        noStopYet(cur, 'T + F, after a second off');
      } else if (s.op === 'back') {
        assert.ok(Date.now() < fade.T + F - 40, 'the step is inside the fade');
        noStopYet(cur, 'the switch goes back on');
        camera = s.camera;
        if (!sameCamera(asked, camera)) {
          coverage.otherCamera = (coverage.otherCamera || 0) + 1;
          const old = cur;
          const at = say(true, { fade: true });
          stopped(old, at, `on with camera '${camera}', engine asked for '${asked}'`);
          asked = camera;
          engines += 1;
          fade = null;
          await until(`engine ${engines} boots`, () => pids.length >= engines);
          cur = pids[engines - 1];
          await until(`phase running, engine ${engines}`, () => app.view.phase === 'running');
          assert.equal(got(cur, 'start')[0].data.camera, inUse(asked), 'the new engine is started on the new camera');
          assert.equal(got(old, 'set', true).length, 1, 'the old engine is not switched back on');
          continue;
        }
        coverage.sameCamera = (coverage.sameCamera || 0) + 1;
        if (camera !== asked) coverage.sameByName = (coverage.sameByName || 0) + 1;
        const t = say(true, { fade: true });
        assert.equal(app.view.phase, fade.before, 'the phase of before T is shown again');
        await until('set enabled true', () => got(cur, 'set', true).some((e) => e.t >= t - EARLY), LATE);
        await sleep(F + 120);
        noStopYet(cur, 'ever, for a cancelled T');
        assert.ok(alive(cur), 'the same engine lives on');
        assert.equal(app.view.phase, fade.before);
        fade = null;
      } else if (s.op === 'error' || s.op === 'exit') {
        noStopYet(cur, `the engine ${s.op}`);
        tell(cur, s.op);
        const done = await until(`engine ${s.op}`, () => lines(cur).find((e) => e.kind === 'did' && e.data === s.op), LATE);
        assert.ok(done.t < fade.T + F - 20, 'the step is inside the fade');
        if (s.op === 'error') stopped(cur, done.t, 'an engine error stops at once');
        else await until('the engine is gone', () => gone.has(cur), LATE);
        fade = null;
      } else if (s.op === 'expire') {
        stopped(cur, fade.T + F, 'stop at T + F');
        fade = null;
      }
      if (s.gap !== undefined) await sleep(s.gap);
    }

    // Leave nothing running: whatever is left is quit.
    if (on || fade) {
      const T = say(false, undefined);
      if (cur === null && engines > 0) await unstarted();
      if (cur != null && !stops.some((x) => x.pid === cur)) stopped(cur, T, 'the final quit');
    }
    await sleep(KILL + LATE + 100);
    scan();

    assert.equal(pids.length, engines, 'one engine for each switch on from stopped, none otherwise');
    for (const { pid, at, why } of stops) {
      const boot = lines(pid)[0].t;
      const received = got(pid, 'stop');
      assert.equal(received.length, 1, `${why}: one stop, got ${received.length}`);
      const due = Math.max(at, boot);
      const late = received[0].t - due;
      assert.ok(received[0].t >= at - EARLY && late <= LATE, `${why}: stop ${received[0].t - at} ms after it was due`);
      assert.ok(gone.has(pid), `${why}: the engine is gone`);
      if (hung.has(pid)) {
        coverage.killed = (coverage.killed || 0) + 1;
        const lived = gone.get(pid) - received[0].t;
        assert.ok(lived >= KILL - 60 && lived <= KILL + LATE + 100, `${why}: a hung engine killed after ${lived} ms`);
      }
    }
    for (const pid of pids) assert.ok(!alive(pid), 'no engine is left');
    let off = 0;
    for (const v of views) {
      if (!v.on) { off += 1; assert.equal(v.phase, 'off', 'every view published while off says off'); }
    }
  } catch (error) {
    const t0 = history.length ? history[0].t : 0;
    const trace = pids.map((pid) => `engine ${pid}: ` + lines(pid)
      .filter((e) => !(e.kind === 'line' && e.data.cmd === 'context'))
      .map((e) => `${e.t - t0} ${e.kind === 'line' ? e.data.cmd + (e.data.cmd === 'set' ? ':' + e.data.enabled : '') : e.kind + (e.data ? ':' + e.data : '')}`)
      .join(', ') + (gone.has(pid) ? `, gone ${gone.get(pid) - t0}` : ', alive'));
    error.message += `\nsteps ${JSON.stringify(steps)}\nswitch ${history.map((h) => `${h.t - t0}:${h.enabled ? 'on' : 'off'}${h.fade ? '' : '(no fade)'}`).join(' ')}\n${trace.join('\n')}\nphases ${views.map((v) => `${v.t - t0}:${v.phase}`).filter((x, i, a) => i === 0 || x.split(':')[1] !== a[i - 1].split(':')[1]).join(' ')}`;
    throw error;
  } finally {
    clearInterval(watcher);
    await Promise.race([app.stop(), sleep(KILL + 1000)]);
    for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('EC-38 fade then stop, over generated sequences of on, off, quit, error, exit, hang and camera changes', { timeout: 900000 }, async () => {
  const coverage = {};
  const failures = [];
  const only = process.env.EC38_ONLY ? Number(process.env.EC38_ONLY) : null;
  let next = 0;
  const worker = async () => {
    while (next < CASES && failures.length < 5) {
      const i = next;
      next += 1;
      if (only !== null && i !== only) continue;
      try {
        await run(generate(SEED + i * 7919), coverage);
      } catch (error) {
        failures.push(`case ${i} (seed ${SEED}): ${error.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  console.log('covered', JSON.stringify(coverage));
  assert.equal(failures.length, 0, failures.join('\n\n'));
  if (only === null && CASES >= 96) {
    for (const op of ['on', 'off', 'quit', 'stop', 'back', 'error', 'exit', 'expire', 'hang', 'pause', 'off-again', 'killed',
      'sameCamera', 'sameByName', 'otherCamera']) {
      assert.ok(coverage[op] > 0, `the generator never reached ${op}`);
    }
    assert.ok(coverage.fadeFrom.running > 0 && coverage.fadeFrom.paused > 0, 'fades from running and from paused');
  }
});

// Fixed cases from the text of EC-38, for the states the sequences above do not reach.

/** An app with its stand-in engines, switched on and, unless mute, running. */
async function session(t, { mute = false, camera: first = 'c1' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec38-'));
  const helper = path.join(dir, 'engine');
  fs.writeFileSync(helper, ENGINE, { mode: 0o755 });
  const env = { ...process.env, EC38_LOG: dir };
  if (mute) env.EC38_MUTE = '1';
  const phases = [];
  const views = [];
  const app = new EyeContact({ helper, supported: true, env, publish: (v) => { phases.push(v.phase); views.push({ t: Date.now(), move: v.suggestMove }); } });
  const pids = () => fs.readdirSync(dir).map((f) => /^engine-(\d+)\.log$/.exec(f)).filter(Boolean).map((m) => Number(m[1]))
    .sort((a, b) => lines(a)[0].t - lines(b)[0].t);
  const lines = (pid) => fs.readFileSync(path.join(dir, `engine-${pid}.log`), 'utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const got = (pid, cmd, enabled) => lines(pid).filter((e) => e.kind === 'line' && e.data.cmd === cmd
    && (enabled === undefined || e.data.enabled === enabled));
  const until = async (what, ok, ms = 6000) => {
    const end = Date.now() + ms;
    while (!ok()) {
      if (Date.now() > end) assert.fail(`never happened: ${what}; phase ${app.view.phase}; ${pids().map((p) => JSON.stringify(lines(p)))}`);
      await sleep(5);
    }
  };
  t.after(async () => {
    await Promise.race([app.stop(), sleep(KILL + 1000)]);
    for (const pid of pids()) if (alive(pid)) process.kill(pid, 'SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const set = (enabled, { fade = true, camera = 'c1', narrow = false, display = null } = {}) => {
    const at = Date.now();
    app.configure({ enabled, camera, display, narrow }, fade ? { fade: true } : undefined);
    return at;
  };
  set(true, { camera: first });
  await until('the engine starts', () => pids().length === 1 && got(pids()[0], 'start').length === 1);
  const pid = pids()[0];
  if (!mute) await until('running', () => app.view.phase === 'running');
  const tell = async (what, phase) => {
    order(dir, pid, what);
    await until(`${what}`, () => (phase ? app.view.phase === phase : lines(pid).some((e) => e.kind === 'did' && e.data === what)));
  };
  /** The one stop of an engine, `due` milliseconds after `at`. */
  const stopAfter = async (p, at, due, what) => {
    await until(`${what}: stop`, () => got(p, 'stop').length > 0, due + LATE);
    const late = got(p, 'stop')[0].t - at - due;
    assert.ok(late >= -EARLY && late <= LATE, `${what}: stop ${late + due} ms after, wanted ${due}`);
  };
  const quiet = async (ms = F + 200) => {
    const count = pids().length;
    await sleep(ms);
    assert.equal(pids().length, count, 'no engine starts while the switch is off');
    assert.equal(app.view.phase, 'off');
    for (const p of pids()) assert.ok(!alive(p), 'no engine is left');
  };
  return { app, set, dir, pid, pids, lines, got, until, tell, stopAfter, quiet, phases, views };
}

for (const [name, what, phase] of [['starting', null, 'starting'], ['waiting', 'waiting', 'waiting'],
  ['viewer_unknown', 'viewer_unknown', 'viewer_unknown']]) {
  test(`EC-38 off from the phase ${name} stops at once`, async (t) => {
    const s = await session(t, { mute: what === null });
    if (what) await s.tell(what, phase);
    assert.equal(s.app.view.phase, phase);
    const T = s.set(false);
    assert.equal(s.app.view.phase, 'off');
    await s.stopAfter(s.pid, T, 0, name);
    await s.quiet();
  });
}

test('EC-38 stop() during the fade stops at once and resolves when the engine is gone', async (t) => {
  const s = await session(t);
  s.set(false);
  await sleep(60);
  const at = Date.now();
  await s.app.stop();
  assert.ok(!alive(s.pid), 'gone when the promise resolves');
  await s.stopAfter(s.pid, at, 0, 'stop()');
  assert.equal(s.got(s.pid, 'stop').length, 1);
});

test('EC-38 stop() of a hung engine resolves only once it has been killed, 1.5 s after stop', async (t) => {
  const s = await session(t);
  await s.tell('hang');
  const at = Date.now();
  await s.app.stop();
  const took = Date.now() - at;
  assert.ok(!alive(s.pid), 'gone when the promise resolves');
  assert.ok(took >= KILL - 60 && took <= KILL + LATE + 100, `resolved after ${took} ms`);
});

test('EC-38 a closed window during the fade stops at once, and only once', async (t) => {
  const s = await session(t);
  s.set(false);
  await sleep(60);
  const at = s.set(false, { fade: false });
  await s.stopAfter(s.pid, at, 0, 'window closed');
  await s.quiet(F + 200);
  assert.equal(s.got(s.pid, 'stop').length, 1);
});

test('EC-38 each off starts its own 250 ms, also after a cancelled one', async (t) => {
  const s = await session(t);
  s.set(false);
  await sleep(180);
  s.set(true);
  assert.equal(s.app.view.phase, 'running');
  await sleep(20);
  const T = s.set(false);
  await sleep(150); // past the first deadline
  assert.equal(s.got(s.pid, 'stop').length, 0);
  await s.stopAfter(s.pid, T, F, 'second off');
  await s.quiet();
  assert.equal(s.got(s.pid, 'stop').length, 1);
  assert.deepEqual(s.got(s.pid, 'set').map((e) => e.data.enabled), [true, false, true, false]);
});

test('EC-38 a change of window placement during the fade does not cut it or cancel it', async (t) => {
  const s = await session(t);
  const T = s.set(false);
  await sleep(60);
  s.set(false, { narrow: true, display: 2 });
  await s.stopAfter(s.pid, T, F, 'placement changed');
  await s.quiet();
});

for (const hung of [false, true]) {
  const how = hung ? 'an engine that ignores stop' : 'an engine';
  test(`EC-38 on with another camera during the fade stops ${how} at once and starts one new one when it is gone`, async (t) => {
    const s = await session(t);
    if (hung) await s.tell('hang');
    const T = s.set(false);
    await sleep(60);
    const at = s.set(true, { camera: 'c2' });
    assert.ok(at < T + F, 'the second switch came during the fade');
    await s.stopAfter(s.pid, at, 0, 'other camera');
    await s.until('the new camera is started', () => s.pids().length === 2 && s.got(s.pids()[1], 'start').length === 1);
    await s.until('running again', () => s.app.view.phase === 'running');
    const [old, next] = s.pids();
    const born = s.lines(next)[0].t;
    if (hung) {
      // It never exits by itself: it is gone only once it is killed, 1.5 s after stop.
      const after = born - s.got(old, 'stop')[0].t;
      assert.ok(after >= KILL - 60 && after <= KILL + LATE + 300, `new engine ${after} ms after the stop`);
    } else {
      const exit = s.lines(old).find((e) => e.kind === 'exit');
      assert.ok(exit && born >= exit.t, `the new engine booted at ${born}, the old one left at ${exit && exit.t}`);
    }
    assert.equal(alive(old), false);
    assert.equal(s.got(next, 'start')[0].data.camera, 'c2');
    await sleep(F + 200);
    assert.equal(s.pids().length, 2, 'exactly one new engine');
    assert.equal(s.got(old, 'stop').length, 1);
    assert.equal(s.got(old, 'set', true).length, 1, 'the old engine is not switched back on');
    assert.equal(s.got(next, 'stop').length, 0);
    assert.equal(s.app.view.phase, 'running');
  });
}

for (const fade of [true, false]) {
  const how = fade ? 'a pick that asks for the fade' : 'a pick without the fade';
  test(`EC-38 off, another camera picked while off, on inside the fade (${how}): one new engine, on that camera`, async (t) => {
    const s = await session(t);
    const T = s.set(false);
    await sleep(50);
    s.set(false, { camera: 'c2', fade });
    await sleep(50);
    const on = s.set(true, { camera: 'c2' });
    assert.ok(on < T + F, 'switched on inside the fade');
    await s.until('a second engine starts', () => s.pids().length === 2 && s.got(s.pids()[1], 'start').length === 1);
    await s.until('running again', () => s.app.view.phase === 'running');
    await sleep(F + 300);
    const [old, next] = s.pids();
    assert.equal(s.pids().length, 2, 'exactly one new engine');
    assert.equal(alive(old), false, 'the old engine is stopped');
    assert.equal(s.got(old, 'stop').length, 1);
    assert.ok(s.got(old, 'stop')[0].t <= on + LATE, 'stopped no later than the switch back on');
    assert.equal(s.got(old, 'set', true).length, 1, 'the old engine is not switched back on');
    assert.ok(s.lines(next)[0].t >= s.lines(old).find((e) => e.kind === 'exit').t, 'the new one boots after the old is gone');
    assert.equal(s.got(next, 'start')[0].data.camera, 'c2');
    assert.equal(s.got(next, 'stop').length, 0);
    assert.equal(s.app.view.phase, 'running');
  });
}

test('EC-38 after an engine exit during the fade, on starts a new engine and it stays', async (t) => {
  const s = await session(t);
  s.set(false);
  await sleep(40);
  await s.tell('exit');
  await s.quiet(F + 200);
  s.set(true);
  await s.until('a new engine runs', () => s.pids().length === 2 && s.app.view.phase === 'running');
  await sleep(F + 200);
  assert.equal(s.got(s.pids()[1], 'stop').length, 0);
  assert.equal(s.app.view.phase, 'running');
});

// Restarts after a crash or a stall (docs/eye-contact/APP.md), and what switching off does to them.

/** Waits for the n-th engine (from 1) to run, and gives its pid. */
async function runs(s, n) {
  await s.until(`engine ${n} runs`, () => s.pids().length === n && s.got(s.pids()[n - 1], 'start').length === 1
    && s.app.view.phase === 'running', 8000);
  return s.pids()[n - 1];
}

/** Lets an engine exit by itself, and gives the time it did. */
async function crash(s, pid) {
  order(s.dir, pid, 'exit');
  await s.until('the engine is gone', () => !alive(pid));
  return s.lines(pid).find((e) => e.kind === 'exit').t;
}

/** Longer than any restart could be on its way. */
const NO_MORE = 5000;

/** Crashes the running engine, number `from`, until no more come: two restarts, after 1 s and 2 s. */
async function exhausted(s, from) {
  let pid = await runs(s, from);
  for (const [n, delay] of [[from + 1, 1000], [from + 2, 2000]]) {
    const gone = await crash(s, pid);
    pid = await runs(s, n);
    const after = s.lines(pid)[0].t - gone;
    assert.ok(after >= delay - 100 && after <= delay + 600, `restart ${after} ms after the exit, wanted ${delay}`);
  }
  await crash(s, pid);
  await sleep(NO_MORE);
  assert.equal(s.pids().length, from + 2, 'two restarts and no more');
  assert.notEqual(s.app.view.phase, 'running');
}

test('restarts after a crash or a stall', { concurrency: true, timeout: 120000 }, async (t) => {
  const cases = [];
  const it = (name, fn) => cases.push(t.test(name, async (tt) => fn(await session(tt))));

  it('there are two restarts, and two again after off and on', async (s) => {
    await exhausted(s, 1);
    s.set(false);
    await sleep(F + 100);
    s.set(true);
    await exhausted(s, 4);
  });

  it('there are two restarts, and two again after picking another camera', async (s) => {
    await exhausted(s, 1);
    s.set(true, { camera: 'c2' });
    await exhausted(s, 4);
  });

  for (const [how, fade] of [['off', true], ['quit', false]]) {
    for (const [nth, wait] of [[1, 100], [1, 700], [2, 1500]]) {
      it(`${how} ${wait} ms after crash ${nth}, with a restart pending, starts no engine`, async (s) => {
        let pid = await runs(s, 1);
        if (nth === 2) {
          await crash(s, pid);
          pid = await runs(s, 2);
        }
        const gone = await crash(s, pid);
        await sleep(gone + wait - Date.now());
        assert.equal(s.pids().length, nth, 'the restart is still pending');
        s.set(false, { fade });
        assert.equal(s.app.view.phase, 'off');
        await sleep(NO_MORE);
        assert.equal(s.pids().length, nth, 'no engine starts while the switch is off');
        assert.equal(s.app.view.phase, 'off');
      });
    }
  }

  it('the move button goes at the moment of off, and needs 1.5 s again after on', async (s) => {
    const pid = await runs(s, 1);
    s.app.setReading(true);
    s.app.callEvent({ type: 'vad', channel: 'you', speaking: true });
    assert.equal(s.app.view.suggestMove, false);
    // 12.7 degrees in all, with neither angle above 12.
    const looked = Date.now();
    order(s.dir, pid, 'gaze [9, 9]');
    await s.until('the button shows', () => s.app.view.suggestMove === true, 3000);
    const shown = Date.now() - looked;
    assert.ok(shown >= 1500 - EARLY && shown <= 2200, `shown after ${shown} ms`);

    const from = s.views.length;
    s.set(false);
    assert.equal(s.app.view.suggestMove, false, 'gone at the moment of off');
    assert.ok(s.views.length > from && s.views.slice(from).every((v) => v.move === false), 'and published as gone');
    await sleep(100);
    assert.equal(s.app.view.suggestMove, false, 'samples during the fade do not bring it back');
    const on = s.set(true);
    assert.equal(s.app.view.suggestMove, false);
    await s.until('the button shows again', () => s.app.view.suggestMove === true, 3000);
    const early = s.views.slice(from).find((v) => v.move === true).t - on;
    assert.ok(early >= 1500 - EARLY && early <= 2200, `shown again ${early} ms after on`);
  });

  it('an engine that goes quiet across a quick off and on is restarted after the status limit', async (s) => {
    const pid = await runs(s, 1);
    s.set(false);
    await sleep(60);
    await s.tell('mute');
    const quiet = Date.now();
    const on = s.set(true);
    assert.ok(on - (quiet - 60) < F, 'switched on inside the fade');
    await s.until('the quiet engine is stopped', () => s.got(pid, 'stop').length > 0, 6000);
    const after = s.got(pid, 'stop')[0].t - quiet;
    // The last status came at most 100 ms before it went quiet.
    assert.ok(after >= 3700 && after <= 4600, `stopped ${after} ms after it went quiet`);
    const next = await runs(s, 2);
    assert.ok(s.lines(next)[0].t - on <= 4000 + 1000 + 700, 'restarted');
    assert.equal(alive(pid), false);
    await sleep(F + 200);
    assert.equal(s.pids().length, 2);
  });

  await Promise.all(cases);
});

// Which camera is "the same camera" when the switch goes back on during the fade. The stand-in lists c1 and c2,
// so an engine asked for the default, or for a camera that is gone, uses c1.

const commands = (s, pid) => s.lines(pid).filter((e) => e.kind === 'line' && e.data.cmd !== 'context')
  .map((e) => (e.data.cmd === 'set' ? `set:${e.data.enabled}` : e.data.cmd));
const FIRST = ['list_cameras', 'set:true', 'start'];

/** Switches off, waits, and switches on with `camera`, which EC-38 counts as the running engine's own. */
async function keeps(s, camera, before = 'running', off = camera) {
  const pid = s.pids()[s.pids().length - 1];
  const count = s.pids().length;
  const had = commands(s, pid);
  const T = s.set(false, { camera: off });
  assert.equal(s.app.view.phase, 'off');
  await sleep(60);
  const at = s.set(true, { camera });
  assert.ok(at < T + F, 'switched on inside the fade');
  assert.equal(s.app.view.phase, before, 'the phase of before T is shown again');
  await sleep(F + 250);
  assert.equal(s.pids().length, count, 'no other engine is started');
  assert.deepEqual(commands(s, pid), [...had, 'set:false', 'set:true']);
  assert.ok(alive(pid), 'the same engine lives on');
  assert.equal(s.app.view.phase, before);
}

/** Switches off, waits, and switches on with `camera`, which EC-38 counts as another camera. */
async function changes(s, asked, camera) {
  const old = s.pids()[0];
  const T = s.set(false, { camera: asked });
  await sleep(60);
  const seen = s.phases.length;
  const at = s.set(true, { camera });
  assert.ok(at < T + F, 'switched on inside the fade');
  await s.stopAfter(old, at, 0, 'another camera');
  await s.until('one new engine runs', () => s.pids().length === 2 && s.app.view.phase === 'running');
  await sleep(F + 250);
  assert.equal(s.pids().length, 2, 'exactly one new engine');
  const next = s.pids()[1];
  assert.deepEqual(commands(s, old), [...FIRST, 'set:false', 'stop']);
  assert.deepEqual(commands(s, next), FIRST);
  assert.equal(s.got(next, 'start')[0].data.camera, inUse(camera));
  assert.ok(!alive(old), 'the old engine is gone');
  assert.ok(s.lines(next)[0].t >= s.lines(old).find((e) => e.kind === 'exit').t, 'the new one boots after the old is gone');
  const shown = s.phases.slice(seen).filter((p, i, a) => i === 0 || p !== a[i - 1]);
  assert.deepEqual(shown.slice(-2), ['starting', 'running'], `phases after on: ${shown}`);
}

test('EC-38 camera changes during the fade', { concurrency: 4, timeout: 120000 }, async (t) => {
  const cases = [];
  const it = (name, asked, fn) => cases.push(t.test(name, async (tt) => fn(await session(tt, { camera: asked }))));

  for (const [how, asked, camera] of [
    ['the default again', '', ''],
    ['the same named camera', 'c1', 'c1'],
    ['the same second camera', 'c2', 'c2'],
    ['the default, then the camera in use picked by name', '', 'c1'],
    ['a camera that is gone, asked for again', 'gone', 'gone'],
    ['a camera that is gone, then the camera in use picked by name', 'gone', 'c1'],
  ]) {
    it(`same camera (${how}): the engine is kept`, asked, (s) => keeps(s, camera, 'running', asked));
  }

  it('same camera from paused (the default, then the camera in use picked by name)', '', async (s) => {
    await s.tell('pause', 'paused');
    await keeps(s, 'c1', 'paused', '');
  });

  // The camera in use was picked by name while off, and not yet switched on: it counts as well.
  it('same camera (another picked while off, then the camera in use by name)', '', async (s) => {
    const T = s.set(false, { camera: '' });
    await sleep(30);
    s.set(false, { camera: 'c2' });
    await sleep(30);
    assert.ok(s.set(true, { camera: 'c1' }) < T + F);
    assert.equal(s.app.view.phase, 'running');
    await sleep(F + 250);
    assert.equal(s.pids().length, 1);
    assert.deepEqual(commands(s, s.pid), [...FIRST, 'set:false', 'set:true']);
  });

  for (const [how, asked, camera] of [
    ['a named camera, then the default, which would use that camera', 'c1', ''],
    ['a named camera, then the default, which would use a different one', 'c2', ''],
    ['the default, then a camera not in use', '', 'c2'],
    ['a named camera, then a different one', 'c1', 'c2'],
    ['the second camera, then the first', 'c2', 'c1'],
  ]) {
    it(`another camera (${how}): the old engine stops and one new one starts`, asked, (s) => changes(s, asked, camera));
  }

  // The engine was asked for the first setting for as long as it runs, whatever was picked at a later T.
  for (const [how, asked] of [['the default', ''], ['a camera that is gone', 'gone']]) {
    it(`same camera a second time: asked for ${how}, kept by name, off, then ${how} again`, asked, async (s) => {
      await keeps(s, 'c1', 'running', asked);
      await keeps(s, asked, 'running', 'c1');
    });
  }

  await Promise.all(cases);
});
