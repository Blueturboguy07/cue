'use strict';
// EC-41, the compiled model cache, through the built program only. macOS. Every run has a scratch HOME.
//   CUE_EYE_BIN, CUE_EYE_FACE_VIDEO, CUE_EYE_ORT (optional), and ffmpeg on PATH.
// What the layout is comes from the text ($HOME/Library/Caches/cue-eye/coreml, `data` and its list) and from
// listing the folder after a start. The marker's name is not written: a start is killed while it is there.
// Not covered: a full disk (it cannot be made from here without a volume of its own).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { CUE_EYE_BIN: bin, CUE_EYE_FACE_VIDEO: video, CUE_EYE_ORT: ort } = process.env;
const skip = (!(bin && video) && 'set CUE_EYE_BIN and CUE_EYE_FACE_VIDEO')
  || (process.platform !== 'darwin' && 'CoreML is on a Mac only');
const REAL = path.join(__dirname, '..', 'native', 'eye-contact', 'models');
const FRAME = 640 * 360;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ec41-'));
process.on('exit', () => {
  spawnSync('chmod', ['-R', 'u+w', root]);
  fs.rmSync(root, { recursive: true, force: true });
});

const tool = (name, args) => {
  const got = spawnSync(name, args, { timeout: 120000, maxBuffer: 1 << 28 });
  assert.equal(got.status, 0, `${name}: ${got.stderr}`);
  return got.stdout;
};
const grey = (file) => tool('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);

let ready;
function fixtures() {
  if (ready) return ready;
  const clip = path.join(root, 'face.mp4');
  tool('ffmpeg', ['-v', 'error', '-i', video, '-t', '1', '-vf', 'scale=640:360', '-an', clip]);
  const models = path.join(root, 'models');
  fs.mkdirSync(models);
  for (const name of fs.readdirSync(REAL)) {
    if (name.endsWith('.onnx') && name !== 'eye_draw_light.onnx') fs.copyFileSync(path.join(REAL, name), path.join(models, name));
  }
  return (ready = { clip, models, frames: grey(clip).length / FRAME });
}

let n = 0;
const freshHome = () => fs.mkdtempSync(path.join(root, 'home-'));
const cacheOf = (home) => path.join(home, 'Library', 'Caches', 'cue-eye', 'coreml');

function start(home) {
  const { clip, models } = fixtures();
  const output = path.join(root, `o${++n}.mp4`);
  const env = { ...process.env, HOME: home };
  delete env.CUE_EYE_PROVIDER;
  delete env.CUE_EYE_MODELS;
  if (home === undefined) delete env.HOME;
  if (ort) env.ORT_DYLIB_PATH = ort;
  const child = spawn(bin, ['--models', models, '--input', clip, '--output', output], { env });
  let log = '';
  child.stdout.on('data', (c) => { log += c; });
  child.stderr.on('data', (c) => { log += c; });
  const from = Date.now();
  const done = new Promise((resolve) => {
    const limit = setTimeout(() => child.kill('SIGKILL'), 90000);
    child.on('close', (status, signal) => { clearTimeout(limit); resolve({ status, signal, log, output, ms: Date.now() - from }); });
  });
  return { child, done };
}

let cpu;
function reference() {
  if (cpu) return cpu;
  const { clip, models } = fixtures();
  const output = path.join(root, 'cpu.mp4');
  tool('env', [`HOME=${freshHome()}`, 'CUE_EYE_PROVIDER=cpu', ...(ort ? [`ORT_DYLIB_PATH=${ort}`] : []),
    bin, '--models', models, '--input', clip, '--output', output]);
  return (cpu = grey(output));
}

// A complete file with the drawing in it: exit 0, every frame, and no frame further from the processor's
// than eye-contact-draw-model.test.js allows.
function drew(got) {
  assert.equal(got.status, 0, `status ${got.status} ${got.signal}: ${got.log}`);
  assert.match(got.log, /drawing with eye_draw\.onnx on /, got.log);
  const pixels = grey(got.output);
  assert.equal(pixels.length / FRAME, fixtures().frames, 'the file is not complete');
  const want = reference();
  for (let at = 0; at < want.length; at += FRAME) {
    let far = 0;
    for (let i = at; i < at + FRAME; i++) if (Math.abs(pixels[i] - want[i]) > 8) far++;
    assert.ok(far <= 5, `frame ${at / FRAME} differs in ${far} pixels`);
  }
}
const run = async (home) => start(home).done;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    out.push(p);
    if (e.isDirectory()) walk(p, out);
  }
  return out;
}
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const snapshot = (dir) => walk(dir).sort().map((p) => {
  const s = fs.lstatSync(p);
  return [path.relative(dir, p), s.isFile() ? sha(p) : s.isSymbolicLink() ? fs.readlinkSync(p) : 'folder', s.mode];
});

// A HOME whose cache was written by a start that worked.
let template;
async function warm() {
  if (!template) {
    template = freshHome();
    drew(await run(template));
  }
  const home = freshHome();
  fs.cpSync(template, home, { recursive: true, preserveTimestamps: true });
  const C = cacheOf(home);
  const hex = fs.readdirSync(C).filter((name) => /^[0-9a-f]{16}$/.test(name));
  assert.equal(hex.length, 1, `expected one model folder in ${C}: ${fs.readdirSync(C)}`);
  const model = path.join(C, hex[0]);
  const data = path.join(model, 'data');
  const files = walk(data).filter((p) => fs.statSync(p).isFile());
  assert.ok(files.length > 0, 'nothing under data');
  return { home, C, model, data, files };
}
const weight = (c) => c.files.find((f) => f.endsWith(path.join('mlmodelc', 'weights', 'weight.bin'))) ?? c.files.find((f) => f.endsWith('weight.bin'));

// What a damaged cache must show after one start: the damage is gone, whatever was rebuilt.
const changes = {
  'a missing file': (c) => { const f = weight(c); fs.rmSync(f); return () => assert.ok(fs.existsSync(f), 'still missing'); },
  'a missing folder': (c) => { const d = path.dirname(weight(c)); fs.rmSync(d, { recursive: true }); return () => assert.ok(fs.existsSync(d), 'still missing'); },
  'a truncated file': (c) => {
    const f = weight(c); const half = fs.statSync(f).size >> 1; fs.truncateSync(f, half);
    return () => assert.notEqual(fs.statSync(f).size, half, 'still truncated');
  },
  'a longer file': (c) => {
    const f = weight(c); fs.appendFileSync(f, 'x'); const size = fs.statSync(f).size;
    return () => assert.notEqual(fs.statSync(f).size, size, 'still longer');
  },
  'a same-size changed file': (c) => {
    const f = weight(c); const bytes = fs.readFileSync(f); bytes[bytes.length >> 1] ^= 0xff; fs.writeFileSync(f, bytes);
    const bad = sha(f);
    return () => assert.notEqual(sha(f), bad, 'the changed bytes are still there');
  },
  'an added file': (c) => { const f = path.join(c.data, 'added'); fs.writeFileSync(f, 'x'); return () => assert.ok(!fs.existsSync(f), 'still there'); },
  'an added empty folder': (c) => { const f = path.join(c.data, 'added-folder'); fs.mkdirSync(f); return () => assert.ok(!fs.existsSync(f), 'still there'); },
  'a link added under data': (c) => {
    const outside = path.join(c.home, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'mine'), 'mine');
    const link = path.join(c.data, 'link'); fs.symlinkSync(outside, link);
    const before = snapshot(outside);
    return () => { assert.ok(!fs.existsSync(link), 'the link is still there'); assert.deepEqual(snapshot(outside), before, 'outside was touched'); };
  },
  'a file replaced by a link to an equal copy outside': (c) => {
    const f = weight(c); const copy = path.join(c.home, 'copy'); fs.renameSync(f, copy); fs.symlinkSync(copy, f);
    const before = sha(copy);
    return () => { assert.ok(!fs.lstatSync(f).isSymbolicLink(), 'the link is still there'); assert.equal(sha(copy), before, 'outside was touched'); };
  },
};
for (const [what, change] of Object.entries(changes)) {
  test(`EC-41 ${what}: the start draws and the cache is built again`, { skip }, async () => {
    const c = await warm();
    const check = change(c);
    drew(await run(c.home));
    check();
    drew(await run(c.home));
  });
}

// Starts on `home` and stops the process with `signal` while the marker is down.
async function catchAtMarker(home, model, signal) {
  const known = new Set(['data', 'files']);
  for (let tries = 0; tries < 8; tries++) {
    const engine = start(home);
    let marker;
    const end = Date.now() + 30000;
    while (!marker && Date.now() < end && engine.child.exitCode === null) {
      try {
        marker = fs.readdirSync(model).find((name) => !known.has(name));
      } catch { /* being built */ }
      if (!marker) await new Promise((r) => setImmediate(r));
    }
    if (marker) {
      engine.child.kill(signal);
      if (fs.existsSync(path.join(model, marker))) return { engine, marker: path.join(model, marker) };
      engine.child.kill('SIGCONT');
    }
    await engine.done;
  }
  assert.fail('never saw a marker to stop at');
}

test('EC-41 a left-over marker: the start draws, builds again and removes the marker', { skip }, async () => {
  const c = await warm();
  const { engine, marker } = await catchAtMarker(c.home, c.model, 'SIGKILL');
  await engine.done;
  assert.ok(fs.existsSync(marker), 'the marker did not stay');
  const old = fs.statSync(weight(c), { bigint: true }).birthtimeNs;
  drew(await run(c.home));
  assert.ok(!fs.existsSync(marker), 'the marker is still there after a run that worked');
  assert.notEqual(fs.statSync(weight(c), { bigint: true }).birthtimeNs, old, 'CoreML was given the model under a marker');
});

for (const level of ['cue-eye', 'coreml']) {
  test(`EC-41 ${level} is a link: no cache, and nothing outside is touched`, { skip }, async () => {
    const c = await warm();
    const at = level === 'coreml' ? c.C : path.dirname(c.C);
    const outside = path.join(c.home, 'elsewhere');
    fs.renameSync(at, outside);
    fs.symlinkSync(outside, at);
    const inner = level === 'coreml' ? outside : path.join(outside, 'coreml');
    fs.mkdirSync(path.join(inner, '0123456789abcdef'));
    fs.writeFileSync(path.join(inner, '0123456789abcdef', 'mine'), 'mine');
    fs.writeFileSync(path.join(outside, 'mine'), 'mine');
    const before = snapshot(outside);
    drew(await run(c.home));
    assert.deepEqual(snapshot(outside), before);
    assert.ok(fs.lstatSync(at).isSymbolicLink(), 'the link itself is outside the cache');
  });
}

const inside = {
  'the model folder': (c) => c.model,
  'data': (c) => c.data,
  'the file list': (c) => path.join(c.model, 'files'),
  'the lock': (c) => path.join(c.C, 'lock'),
  "another model's folder": (c) => path.join(c.C, 'fedcba9876543210'),
};
for (const [what, at] of Object.entries(inside)) {
  test(`EC-41 ${what} is a link: it is not followed`, { skip }, async () => {
    const c = await warm();
    const link = at(c);
    const outside = path.join(c.home, 'elsewhere');
    if (fs.existsSync(link)) fs.renameSync(link, outside);
    else { fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'mine'), 'mine'); }
    // Content that does not match, so that a followed link would be cleared or written.
    if (fs.statSync(outside).isDirectory()) fs.writeFileSync(path.join(outside, 'added'), 'mine');
    else fs.writeFileSync(outside, 'mine');
    fs.symlinkSync(outside, link);
    const dir = fs.statSync(outside).isDirectory();
    const before = dir ? snapshot(outside) : sha(outside);
    drew(await run(c.home));
    assert.ok(fs.existsSync(outside), 'the target was removed');
    assert.deepEqual(dir ? snapshot(outside) : sha(outside), before, 'the target was touched');
  });
}

test('EC-41 HOME unset: it draws', { skip }, async () => {
  drew(await run(undefined));
});

for (const what of ['Library/Caches', 'Library/Caches/cue-eye/coreml']) {
  test(`EC-41 ${what} is not writable: it draws`, { skip }, async () => {
    const home = freshHome();
    const dir = path.join(home, what);
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o500);
    drew(await run(home));
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}

test('EC-41 a damaged cache that is not writable: it draws, twice', { skip }, async () => {
  const c = await warm();
  fs.truncateSync(weight(c), 10);
  spawnSync('chmod', ['-R', 'a-w', c.C]);
  drew(await run(c.home));
  drew(await run(c.home));
});

test('EC-41 two engines together on an empty cache: both draw, and so does the next', { skip }, async () => {
  const home = freshHome();
  const both = await Promise.all([run(home), run(home)]);
  both.forEach(drew);
  drew(await run(home));
});

test('EC-41 two engines together on a damaged cache: both draw, and so does the next', { skip }, async () => {
  const c = await warm();
  fs.truncateSync(weight(c), 10);
  const both = await Promise.all([run(c.home), run(c.home)]);
  both.forEach(drew);
  drew(await run(c.home));
});

test('EC-41 while one engine holds the cache, another waits about 3 s, draws without it and leaves it alone', { skip }, async () => {
  const c = await warm();
  // A paused engine holds the cache for as long as we like.
  const { engine } = await catchAtMarker(c.home, c.model, 'SIGSTOP');
  try {
    const before = snapshot(c.C);
    const other = await run(c.home);
    drew(other);
    assert.ok(other.ms >= 2800, `it took ${other.ms} ms, so it did not wait 3 s for the holder`);
    // A start with no cache compiles the same way and waits for nothing, so the difference is the wait.
    const alone = await run(undefined);
    drew(alone);
    assert.ok(other.ms - alone.ms <= 5000, `it took ${other.ms} ms, ${alone.ms} ms with no cache: more than 3 s of waiting`);
    assert.deepEqual(snapshot(c.C), before, 'the held cache was touched');
  } finally {
    engine.child.kill('SIGCONT');
  }
  drew(await engine.done);
});

test('EC-41 a killed holder releases the cache at once', { skip }, async () => {
  const c = await warm();
  const { engine } = await catchAtMarker(c.home, c.model, 'SIGKILL');
  await engine.done;
  const next = await run(c.home);
  drew(next);
  assert.ok(next.ms < 2800, `it took ${next.ms} ms`);
});

test("EC-41 after a load that worked, other models' folders are removed", { skip }, async () => {
  const c = await warm();
  for (const name of ['0000000000000000', 'fedcba9876543210']) {
    fs.mkdirSync(path.join(c.C, name, 'data'), { recursive: true });
    fs.writeFileSync(path.join(c.C, name, 'data', 'old'), 'old');
  }
  const beside = path.join(path.dirname(c.C), 'beside');
  fs.writeFileSync(beside, 'mine');
  drew(await run(c.home));
  assert.deepEqual(fs.readdirSync(c.C).filter((name) => /^[0-9a-f]{16}$/.test(name)), [path.basename(c.model)]);
  assert.equal(fs.readFileSync(beside, 'utf8'), 'mine', 'something outside the cache was removed');
});
