'use strict';
// EC-40, which drawing model draws, through the built program only.
//   CUE_EYE_BIN          the built cue-eye program
//   CUE_EYE_FACE_VIDEO   a clip of a face; one second of it, 640 wide, is used
//   CUE_EYE_ORT          ONNX Runtime, if the system's own is not the one to use
//   CUE_EYE_TEST_MODELS  optional, for a light model that is refused at load (N = 1)
// and ffmpeg and ffprobe on PATH. No model's hash or pixels are pinned.
//
// Pixel tolerance: a frame may differ from the processor's in at most 5 pixels by more than 8 grey levels.
// On the clip this was written with, the default Mac provider differed from the processor in no pixel at all,
// and the two drawing models differ from each other in 14 to 500 such pixels in most edited frames. So the
// bound leaves room for rounding on another chip and still tells one drawing from another.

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

const { CUE_EYE_BIN: bin, CUE_EYE_FACE_VIDEO: video, CUE_EYE_ORT: ort, CUE_EYE_TEST_MODELS: made } = process.env;
const skip = !(bin && video) && 'set CUE_EYE_BIN and CUE_EYE_FACE_VIDEO';
const mac = skip || (process.platform !== 'darwin' && 'CoreML is on a Mac only');
const REAL = path.join(__dirname, '..', 'native', 'eye-contact', 'models');
const FULL = 'eye_draw.onnx';
const LIGHT = 'eye_draw_light.onnx';
const FRAME = 640 * 360;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ec40-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const tool = (name, args) => {
  const got = spawnSync(name, args, { timeout: 120000, maxBuffer: 1 << 28 });
  assert.equal(got.status, 0, `${name}: ${got.stderr}`);
  return got.stdout;
};

let clip;
function input() {
  if (!clip) {
    const file = path.join(root, 'face.mp4');
    tool('ffmpeg', ['-v', 'error', '-i', video, '-t', '1', '-vf', 'scale=640:360', '-an', file]);
    clip = { file, frames: tool('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'gray', '-']).length / FRAME };
  }
  return clip;
}

let folders = 0;
// A models folder: the real face models, and of the drawing models only what is asked for.
// true: the real file; a Buffer: that content; left out: no file.
function models(draw) {
  const dir = path.join(root, `m${++folders}`);
  fs.mkdirSync(dir);
  for (const name of fs.readdirSync(REAL)) {
    if (name.endsWith('.onnx') && name !== FULL && name !== LIGHT) fs.copyFileSync(path.join(REAL, name), path.join(dir, name));
  }
  for (const [name, what] of Object.entries(draw)) {
    if (what === true) fs.copyFileSync(path.join(REAL, name), path.join(dir, name));
    else fs.writeFileSync(path.join(dir, name), what);
  }
  return dir;
}

function run(dir, { provider, home } = {}) {
  const output = path.join(root, `o${++folders}.mp4`);
  const env = { ...process.env };
  delete env.CUE_EYE_PROVIDER;
  delete env.CUE_EYE_MODELS;
  if (provider) env.CUE_EYE_PROVIDER = provider;
  if (home) env.HOME = home;
  if (ort) env.ORT_DYLIB_PATH = ort;
  const got = spawnSync(bin, ['--models', dir, '--input', input().file, '--output', output, '--bench'],
    { env, encoding: 'utf8', timeout: 180000 });
  const log = `${got.stdout}${got.stderr}`;
  assert.equal(got.status, 0, `status ${got.status} ${got.signal}: ${log}`);
  const pixels = tool('ffmpeg', ['-v', 'error', '-i', output, '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
  assert.equal(pixels.length / FRAME, input().frames, `the file is not complete: ${log}`);
  const lines = log.split('\n');
  return {
    log,
    pixels,
    drawing: lines.filter((l) => /drawing with /.test(l)),
    bench: lines.filter((l) => /drawing_model=/.test(l)),
    aboutLight: lines.filter((l) => l.includes(LIGHT) && !/drawing with |drawing_model=/.test(l)),
  };
}

function names(got, file, provider) {
  assert.equal(got.drawing.length, 1, got.log);
  assert.ok(got.drawing[0].includes(`drawing with ${file} on ${provider}`), got.log);
  assert.ok(got.bench.some((l) => l.includes(`drawing_model=${file}`) && l.includes(`provider=${provider}`)), got.log);
}

function same(a, b, what) {
  assert.equal(a.length, b.length, what);
  for (let at = 0; at < a.length; at += FRAME) {
    let far = 0;
    for (let i = at; i < at + FRAME; i++) if (Math.abs(a[i] - b[i]) > 8) far++;
    assert.ok(far <= 5, `${what}: frame ${at / FRAME} differs in ${far} pixels`);
  }
}

const alone = {};
const onCpu = (file) => (alone[file] ??= run(models({ [file]: true }), { provider: 'cpu' }));

test('EC-40 processor, both files: the light model draws', { skip }, () => {
  const got = run(models({ [FULL]: true, [LIGHT]: true }), { provider: 'cpu' });
  names(got, LIGHT, 'cpu');
  assert.deepEqual(got.aboutLight, []);
  assert.ok(got.pixels.equals(onCpu(LIGHT).pixels), 'not the frames the light model draws by itself');
  assert.ok(!got.pixels.equals(onCpu(FULL).pixels), 'the two models drew the same frames, so nothing was told apart');
});

test('EC-40 processor, only the light file: it draws', { skip }, () => {
  names(onCpu(LIGHT), LIGHT, 'cpu');
});

test('EC-40 processor, light missing: eye_draw.onnx draws and the log says why, once', { skip }, () => {
  names(onCpu(FULL), FULL, 'cpu');
  assert.equal(onCpu(FULL).aboutLight.length, 1, onCpu(FULL).log);
});

const broken = {
  'text': () => Buffer.from('this is not a model\n'),
  'cut short': () => fs.readFileSync(path.join(REAL, LIGHT)).subarray(0, 100000),
  'empty': () => Buffer.alloc(0),
  ...(made && { 'refused at load (N = 1)': () => fs.readFileSync(path.join(made, 'fixed', FULL)) }),
};
for (const [how, content] of Object.entries(broken)) {
  test(`EC-40 processor, light ${how}: eye_draw.onnx draws and the log says why, once`, { skip }, () => {
    const got = run(models({ [FULL]: true, [LIGHT]: content() }), { provider: 'cpu' });
    names(got, FULL, 'cpu');
    assert.equal(got.aboutLight.length, 1, got.log);
    same(got.pixels, onCpu(FULL).pixels, 'against eye_draw.onnx alone');
  });
}

test('EC-40 processor, eye_draw.onnx broken and a good light file: the light model draws', { skip }, () => {
  names(run(models({ [FULL]: Buffer.from('no'), [LIGHT]: true }), { provider: 'cpu' }), LIGHT, 'cpu');
});

test('EC-40 processor, neither file: the file is complete and no drawing model is named', { skip }, () => {
  const got = run(models({}), { provider: 'cpu' });
  assert.deepEqual([got.drawing, got.bench], [[], []], got.log);
});

test('EC-40 Mac default: the same frames edited as the processor with the same model file', { skip: mac }, () => {
  const got = run(models({ [FULL]: true, [LIGHT]: true }), { home: fs.mkdtempSync(path.join(root, 'home-')) });
  names(got, FULL, 'coreml');
  same(got.pixels, onCpu(FULL).pixels, 'coreml against cpu');
});

function files(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name));
}

const damage = {
  'deleted': (home) => fs.rmSync(path.join(home, 'Library'), { recursive: true }),
  'filled with text': (home) => files(home).forEach((f) => fs.writeFileSync(f, 'broken\n')),
  'emptied': (home) => files(home).forEach((f) => fs.truncateSync(f, 0)),
  'cut to half': (home) => files(home).forEach((f) => fs.truncateSync(f, fs.statSync(f).size >> 1)),
  'without its weights': (home) => files(home).filter((f) => f.endsWith('weight.bin')).forEach((f) => fs.rmSync(f)),
};
for (const [how, hurt] of Object.entries(damage)) {
  test(`EC-40 Mac default, CoreML cache ${how}: it still starts and draws`, { skip: mac }, () => {
    const home = fs.mkdtempSync(path.join(root, 'home-'));
    const dir = models({ [FULL]: true });
    run(dir, { home });
    assert.ok(files(home).length > 0, 'no cache was written under HOME, so there was nothing to damage');
    hurt(home);
    const got = run(dir, { home });
    assert.equal(got.drawing.length, 1, got.log);
    assert.ok(got.drawing[0].includes(`drawing with ${FULL}`), got.log);
    same(got.pixels, onCpu(FULL).pixels, 'after the damage');
  });
}

const fresh = () => fs.mkdtempSync(path.join(root, 'home-'));

// No pixel comparison: accelerated runs the face models on the graphics provider too, and no rule says the frames
// are those of the default.
test('EC-40 Mac accelerated, both files: eye_draw.onnx draws on CoreML', { skip: mac }, () => {
  names(run(models({ [FULL]: true, [LIGHT]: true }), { provider: 'accelerated', home: fresh() }), FULL, 'coreml');
});

for (const how of ['missing', 'broken']) {
  test(`EC-40 Mac accelerated, light ${how}: it starts and eye_draw.onnx draws`, { skip: mac }, () => {
    const draw = { [FULL]: true, ...(how === 'broken' && { [LIGHT]: Buffer.from('no') }) };
    names(run(models(draw), { provider: 'accelerated', home: fresh() }), FULL, 'coreml');
  });
}

// EC-40: "a start with eye_draw_light.onnx but without eye_draw.onnx is an error".
test('EC-40 accelerated, only the light file: the start is an error and nothing is written', { skip }, () => {
  const output = path.join(root, `o${++folders}.mp4`);
  const env = { ...process.env, CUE_EYE_PROVIDER: 'accelerated', HOME: fresh() };
  delete env.CUE_EYE_MODELS;
  if (ort) env.ORT_DYLIB_PATH = ort;
  const got = spawnSync(bin, ['--models', models({ [LIGHT]: true }), '--input', input().file, '--output', output],
    { env, encoding: 'utf8', timeout: 180000 });
  assert.equal(got.status, 1, `status ${got.status} ${got.signal}: ${got.stdout}${got.stderr}`);
  assert.ok(`${got.stdout}${got.stderr}`.includes(FULL), `the message does not name ${FULL}: ${got.stderr}`);
  assert.ok(!fs.existsSync(output), 'an output file was left');
});
