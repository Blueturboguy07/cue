'use strict';
// A stand-in engine: a real child process that speaks the engine's newline JSON
// and does what the test tells it over a local socket.
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EyeContact } = require('../src/eye-contact');

const ENGINE = `#!${process.execPath}
const net = require('net');
const env = process.env;
const out = (text, done) => process.stdout.write(text, done);
const sock = net.connect(env.STANDIN_SOCK);
const tell = (m) => sock.write(JSON.stringify(m) + '\\n');
tell({ boot: process.pid, t: Date.now() });
if (env.STANDIN_IGNORE_TERM) process.on('SIGTERM', () => {});
let leaving = false;
// STANDIN_SLOW_STOP: how long it takes to stop by itself; it says so when it gets there.
const leave = () => { if (leaving) return; leaving = true; setTimeout(() => sock.write(JSON.stringify({ left: Date.now() }) + '\\n', () => process.exit(0)), Number(env.STANDIN_SLOW_STOP || 0)); };
const lines = (stream, f) => { let rest = ''; stream.setEncoding('utf8'); stream.on('data', (c) => { const all = (rest + c).split('\\n'); rest = all.pop(); all.forEach((l) => f(JSON.parse(l))); }); };
lines(process.stdin, (m) => {
  tell({ got: m, t: Date.now() });
  if (m.cmd === 'list_cameras' && !env.STANDIN_MUTE) out(JSON.stringify({ ev: 'cameras', items: JSON.parse(env.STANDIN_CAMERAS) }) + '\\n');
  if (m.cmd === 'stop' && !env.STANDIN_IGNORE_STOP) leave();
});
process.stdin.on('end', () => { if (!env.STANDIN_IGNORE_STOP) leave(); });
setInterval(() => {}, 1000);
lines(sock, (m) => {
  if (m.exit !== undefined) process.exit(m.exit);
  out(m.raw, () => tell({ done: m.id, t: Date.now() }));
});
sock.on('error', () => process.exit(9));
sock.on('close', () => process.exit(9));
`;

const CAMERAS = [{ id: 'c1', name: 'One' }, { id: 'c2', name: 'Two' }];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const status = (more = {}) => ({ ev: 'status', advice: 'ok', gaze: [0, 0], ...more });
const AWAY = () => status({ gaze: [9, 9] });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function until(ok, what, ms = 8000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

async function session(t, { ignoreStop = false, ignoreTerm = false, slowStop = 0, mute = false, cameras = CAMERAS, settings = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-'));
  const helper = path.join(dir, 'engine');
  fs.writeFileSync(helper, ENGINE, { mode: 0o755 });
  const engines = [];
  const server = net.createServer((sock) => {
    const engine = { sock, got: [], done: new Map() };
    let rest = '';
    sock.setEncoding('utf8');
    sock.on('error', () => {});
    sock.on('close', () => { engine.closed ??= Date.now(); });
    sock.on('data', (chunk) => {
      const all = (rest + chunk).split('\n');
      rest = all.pop();
      for (const line of all) {
        const m = JSON.parse(line);
        if (m.boot) { engine.pid = m.boot; engine.booted = m.t; engines.push(engine); }
        if (m.left) engine.left = m.left;
        if (m.got) engine.got.push({ ...m.got, t: m.t });
        if (m.done !== undefined) engine.done.set(m.done, m.t);
      }
    });
  });
  const socket = path.join(dir, 's');
  await new Promise((r) => server.listen(socket, r));
  const published = [];
  const env = { ...process.env, STANDIN_SOCK: socket, STANDIN_CAMERAS: JSON.stringify(cameras) };
  if (ignoreStop) env.STANDIN_IGNORE_STOP = '1';
  if (ignoreTerm) env.STANDIN_IGNORE_TERM = '1';
  if (slowStop) env.STANDIN_SLOW_STOP = String(slowStop);
  if (mute) env.STANDIN_MUTE = '1';
  const app = new EyeContact({
    helper, supported: true, env,
    publish: (view) => published.push({ t: Date.now(), view: structuredClone(view) }),
  });
  let ids = 0;
  const s = {
    app, engines, published,
    wanted: { enabled: true, camera: 'c1', display: null, narrow: false, ...settings },
    get engine() { return engines.at(-1); },
    on() { app.configure({ ...s.wanted, enabled: true }); },
    off(options = { fade: true }) { app.configure({ ...s.wanted, enabled: false }, options); },
    // Writes raw text on the engine's stdout and returns the time it was written.
    async raw(text, engine = s.engine) {
      const id = ++ids;
      engine.sock.write(JSON.stringify({ id, raw: text }) + '\n');
      await until(() => engine.done.has(id), 'the engine to write');
      return engine.done.get(id);
    },
    // Writes one protocol line and gives the app time to read it.
    async say(message, settle = 40) {
      const t = await s.raw(JSON.stringify(message) + '\n');
      await sleep(settle);
      return t;
    },
    exit(engine = s.engine) { engine.sock.write(JSON.stringify({ exit: 3 }) + '\n'); },
    async started(n = 1) {
      await until(() => engines.length >= n && engines[n - 1].got.some((m) => m.cmd === 'start'), `start of engine ${n}`, 30000);
      return engines[n - 1];
    },
    async running() {
      s.on();
      await s.started(engines.length + 1);
      await s.say(status());
      await until(() => app.view.phase === 'running', 'running');
      return s;
    },
  };
  t.after(async () => {
    await app.stop();
    for (const e of engines) { if (alive(e.pid)) process.kill(e.pid, 'SIGKILL'); e.sock.destroy(); }
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return s;
}

module.exports = { session, sleep, until, status, AWAY, alive, CAMERAS };
