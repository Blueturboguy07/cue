'use strict';
// How the built engine finds and refuses ONNX Runtime, through the program only. Every wait has a limit.
//   CUE_EYE_BIN          the built cue-eye program
//   CUE_EYE_ORT          a good ONNX Runtime library (1.22 or newer)
//   CUE_EYE_OLD_ORT      optional: a real ONNX Runtime older than 1.22
//   CUE_EYE_BEFORE_BIN   optional: the program as it was before the change
//   CUE_EYE_FACE_VIDEO   optional: a video with a face, for the output comparison
// and ffmpeg, ffprobe and a C compiler on PATH. macOS and Linux only (shell wrappers, .dylib/.so).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

// A scratch HOME for every engine this file starts (EC-41 keeps a cache there).
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-home-'));
const scratchHome = process.env.HOME;
process.on('exit', () => fs.rmSync(scratchHome, { recursive: true, force: true }));

const bin = process.env.CUE_EYE_BIN;
const ort = process.env.CUE_EYE_ORT;
const old = process.env.CUE_EYE_OLD_ORT;
const before = process.env.CUE_EYE_BEFORE_BIN;
const face = process.env.CUE_EYE_FACE_VIDEO;
const skip = !(bin && ort && process.platform !== 'win32') && 'set CUE_EYE_BIN and CUE_EYE_ORT';
const MODELS = path.join(__dirname, '..', 'native', 'eye-contact', 'models');
const EXT = process.platform === 'darwin' ? 'dylib' : 'so';
const USUAL = `libonnxruntime.${EXT}`;
const LIMIT = 30000;

const made = [];
// Removed when the file's process ends, whether its cases passed or failed.
process.on('exit', () => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
const tmp = () => { made.push(fs.mkdtempSync(path.join(os.tmpdir(), 'ort-'))); return made.at(-1); };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const shared = !skip && tmp();

function ffmpeg(...args) {
  const got = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { timeout: LIMIT });
  assert.equal(got.status, 0, String(got.stderr));
  return String(got.stdout);
}

function library(name, source) {
  const c = path.join(shared, `${name}.c`);
  const out = path.join(shared, `${name}.${EXT}`);
  fs.writeFileSync(c, source);
  const got = spawnSync('cc', ['-shared', '-fPIC', '-o', out, c], { timeout: LIMIT });
  assert.equal(got.status, 0, String(got.stderr));
  return out;
}

// ONNX Runtime's public entry: OrtGetApiBase() gives { GetApi(version), GetVersionString() }.
// An older library answers GetApi with null for a version it does not have.
const OLDER = `#include <stddef.h>
#include <stdint.h>
static const void *get_api(uint32_t v) { (void)v; return NULL; }
static const char *get_version(void) { return "1.10.0"; }
static const struct { const void *(*a)(uint32_t); const char *(*b)(void); } base = { get_api, get_version };
const void *OrtGetApiBase(void) { return &base; }
`;

const bad = skip ? {} : (() => {
  const text = path.join(shared, `text.${EXT}`);
  fs.writeFileSync(text, 'not a library\n');
  const truncated = path.join(shared, `truncated.${EXT}`);
  fs.writeFileSync(truncated, fs.readFileSync(ort).subarray(0, 4096));
  const folder = path.join(shared, `folder.${EXT}`);
  fs.mkdirSync(folder);
  return {
    'a missing file': path.join(shared, `nowhere.${EXT}`),
    'a text file': text,
    'a cut off library': truncated,
    'a folder': folder,
    'some other library': library('other', 'int something_else(void) { return 1; }\n'),
    'a library whose entry gives nothing': library('empty', '#include <stddef.h>\nconst void *OrtGetApiBase(void) { return NULL; }\n'),
    'an older ONNX Runtime (stand-in)': library('older', OLDER),
  };
})();

// A PATH whose ffmpeg and ffprobe note their process ids.
function watched() {
  const dir = tmp();
  const pids = path.join(dir, 'pids');
  for (const name of ['ffmpeg', 'ffprobe']) {
    const real = spawnSync('which', [name], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho $$ >> '${pids}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  }
  return {
    PATH: `${dir}${path.delimiter}${process.env.PATH}`,
    left: () => (fs.existsSync(pids) ? fs.readFileSync(pids, 'utf8').split('\n').filter(Boolean).map(Number).filter(alive) : []),
  };
}

function clip() {
  const file = path.join(shared, 'plain.mp4');
  if (!fs.existsSync(file)) ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30:duration=1', '-pix_fmt', 'yuv420p', file);
  return file;
}

function environment(library, extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.ORT_DYLIB_PATH;
  delete env.CUE_EYE_MODELS;
  if (library !== undefined) env.ORT_DYLIB_PATH = library;
  return env;
}

// File mode. Returns what happened and what is left.
function offline(library, { program = bin, input = clip(), output = path.join(tmp(), 'out.mp4'), limit = LIMIT } = {}) {
  const watch = watched();
  const got = spawnSync(program, ['--models', MODELS, '--input', input, '--output', output], {
    encoding: 'utf8', timeout: limit, killSignal: 'SIGKILL', cwd: tmp(), env: environment(library, { PATH: watch.PATH }),
  });
  return { status: got.status, signal: got.signal, stderr: got.stderr, output, left: watch.left() };
}

function refused(got, ...names) {
  assert.equal(got.signal, null, `hung or crashed (${got.signal}): ${got.stderr}`);
  assert.equal(got.status, 1, got.stderr);
  for (const name of names) assert.ok(got.stderr.includes(name), `stderr does not name ${name}: ${got.stderr}`);
  assert.ok(got.stderr.trim().length > names.join('').length + 10, `no reason given: ${got.stderr}`);
  assert.equal(fs.existsSync(got.output), false, 'an output file was written');
  assert.deepEqual(got.left, [], 'ffmpeg left behind');
}

const accepted = (got) => {
  assert.equal(got.status, 0, `${got.signal} ${got.stderr}`);
  assert.ok(fs.statSync(got.output).size > 0);
};

for (const [what, library] of Object.entries(bad)) {
  test(`file mode refuses ${what}`, { skip }, () => refused(offline(library), library));
}

test('file mode: a refused library leaves an earlier output file as it was', { skip }, () => {
  const output = path.join(tmp(), 'out.mp4');
  fs.writeFileSync(output, 'earlier work');
  const got = offline(bad['a missing file'], { output });
  assert.equal(got.status, 1, got.stderr);
  assert.equal(fs.readFileSync(output, 'utf8'), 'earlier work');
});

test('file mode runs with a full path to a good library', { skip }, () => accepted(offline(ort)));

// The docs ask for 1.22 or newer; whether the program itself needs that is not written.
test('file mode with a real ONNX Runtime below 1.22 either runs or refuses, and never hangs', { skip: skip || (!old && 'set CUE_EYE_OLD_ORT') }, (t) => {
  const got = offline(old);
  t.diagnostic(`exit ${got.status}`);
  if (got.status === 0) accepted(got);
  else refused(got, old);
});

// The program in a folder of its own, with things beside it.
function besides(things) {
  const dir = tmp();
  const program = path.join(dir, path.basename(bin));
  fs.copyFileSync(bin, program);
  fs.chmodSync(program, 0o755);
  for (const [name, source] of Object.entries(things)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    if (source === null) fs.mkdirSync(path.join(dir, name));
    else fs.copyFileSync(source, path.join(dir, name));
  }
  return { program, dir: path.basename(dir) };
}

for (const [what, value, name] of [
  ['ORT_DYLIB_PATH unset', undefined, USUAL],
  ['ORT_DYLIB_PATH empty', '', USUAL],
  ['a bare name', `mine.${EXT}`, `mine.${EXT}`],
  ['a relative path', `lib/mine.${EXT}`, `lib/mine.${EXT}`],
]) {
  test(`${what}: the library beside the program is used`, { skip }, () => {
    const { program } = besides({ [name]: ort });
    accepted(offline(value, { program }));
  });
  test(`${what}: a broken library beside the program is refused by name`, { skip }, () => {
    const { program, dir } = besides({ [name]: bad['a text file'] });
    refused(offline(value, { program }), path.join(dir, name));
  });
  test(`${what}: nothing beside the program and nothing on the system`, { skip }, () => {
    const { program } = besides({});
    refused(offline(value, { program }), path.basename(name));
  });
}

test('a folder beside the program with the library name does not hang it', { skip }, () => {
  const { program } = besides({ [USUAL]: null });
  refused(offline(undefined, { program }), USUAL);
});

// Live mode, without a camera: the engine is asked to start a camera that does not exist.
function live(library, { program = bin, starts = 2 } = {}) {
  return new Promise((resolve) => {
    const watch = watched();
    const child = spawn(program, [], { cwd: tmp(), env: { ...environment(library, { PATH: watch.PATH }), CUE_EYE_MODELS: MODELS } });
    const events = [];
    let stderr = '';
    let text = '';
    let errors = 0;
    let stopped = false;
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    const start = () => send({ cmd: 'start', camera: 'no such camera', width: 1280, height: 720, fps: 30, sink: 'preview' });
    const timer = setTimeout(() => child.kill('SIGKILL'), LIMIT);
    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.on('data', (chunk) => {
      const lines = (text + chunk).split('\n');
      text = lines.pop();
      for (const line of lines.filter(Boolean)) {
        const event = JSON.parse(line);
        events.push(event);
        if (event.ev === 'error') {
          errors += 1;
          if (errors < starts) start();
          else send({ cmd: 'list_cameras' });
        }
        if (event.ev === 'cameras') {
          if (!errors) { send({ cmd: 'set', enabled: true }); start(); } else if (!stopped) { stopped = true; send({ cmd: 'stop' }); child.stdin.end(); }
        }
      }
    });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, events, stderr, left: watch.left(), answered: stopped });
    });
    send({ cmd: 'list_cameras' });
  });
}

function startFailed(got, name) {
  const seen = JSON.stringify(got.events);
  const errors = got.events.filter((e) => e.ev === 'error');
  assert.equal(got.signal, null, `hung or crashed (${got.signal}): ${seen} ${got.stderr}`);
  assert.equal(errors.length, 2, `${seen} ${got.stderr}`);
  for (const error of errors) {
    assert.equal(error.code, 'start_failed', seen);
    assert.ok(error.message.includes(name), `the message does not name ${name}: ${seen}`);
    assert.ok(error.message.length > name.length + 10, `no reason given: ${seen}`);
  }
  assert.ok(got.answered, 'still answering after the refusals');
  assert.equal(got.status, 0, `exit after stop: ${got.stderr}`);
  assert.deepEqual(got.left, [], 'ffmpeg left behind');
}

for (const [what, library] of Object.entries(bad)) {
  test(`live mode answers start_failed for ${what}, twice, and stops cleanly`, { skip }, async () => {
    startFailed(await live(library), library);
  });
}

test('live mode names the broken library beside the program', { skip }, async () => {
  const { program, dir } = besides({ [USUAL]: bad['a text file'] });
  startFailed(await live('', { program }), path.join(dir, USUAL));
});

// The picture of every frame, decoded.
const frames = (file) => ffmpeg('-i', file, '-map', '0:v', '-f', 'framemd5', '-').split('\n').filter((l) => l && !l.startsWith('#'));

const faceClip = (name, filter) => () => {
  const file = path.join(shared, `${name}.mp4`);
  ffmpeg('-i', face, '-t', '1', '-an', '-filter_complex', filter, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file);
  return file;
};

for (const [what, make, needsFace, corrected] of [
  ['a plain picture', () => clip(), false, false],
  ['a face', faceClip('face', 'scale=640:-2'), true, true],
  ['two faces', faceClip('two', 'scale=640:-2,split[a][b];[a][b]hstack'), true, false],
  ['a face that leaves and comes back elsewhere', faceClip('moves', "color=black:s=1280x360:r=24[bg];[0:v]scale=640:360[f];[bg][f]overlay=x='if(lt(n,8),0,if(lt(n,16),-700,640))':shortest=1"), true, false],
]) {
  const why = skip || (!before && 'set CUE_EYE_BEFORE_BIN') || (needsFace && !face && 'set CUE_EYE_FACE_VIDEO');
  test(`the output for ${what} is what it was before the change`, { skip: why }, () => {
    const input = make();
    const now = offline(ort, { input, limit: 10 * LIMIT });
    const then = offline(ort, { input, program: before, limit: 10 * LIMIT });
    accepted(now);
    accepted(then);
    assert.ok(frames(now.output).length > 10);
    assert.deepEqual(frames(now.output), frames(then.output));
    if (corrected) assert.notDeepEqual(frames(now.output), frames(input), 'the face was corrected, so the comparison means something');
  });
}
