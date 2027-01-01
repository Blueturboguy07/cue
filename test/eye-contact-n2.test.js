'use strict';
// The engine refuses, at load, a drawing model that cannot take both eyes in one call (N = 2).
// Needs a built engine and ONNX Runtime, so it is skipped unless these are set:
//   CUE_EYE_BIN           the built cue-eye program
//   CUE_EYE_TEST_MODELS   the folder written by eye-contact-n2-models.py
//   ORT_DYLIB_PATH        ONNX Runtime 1.22 or newer
// and ffmpeg on PATH.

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
const models = process.env.CUE_EYE_TEST_MODELS;
const skip = !(bin && models) && 'set CUE_EYE_BIN and CUE_EYE_TEST_MODELS';
const MESSAGE = 'must take both eyes in one call (N = 2)';

function offline(kind) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'n2-'));
  const input = path.join(dir, 'in.mp4');
  const output = path.join(dir, 'out.mp4');
  const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30:duration=1',
    '-pix_fmt', 'yuv420p', input]);
  assert.equal(made.status, 0, String(made.stderr));
  const got = spawnSync(bin, ['--models', path.join(models, kind), '--input', input, '--output', output],
    { encoding: 'utf8', timeout: 120000 });
  const size = fs.existsSync(output) ? fs.statSync(output).size : null;
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: got.status, text: `${got.stdout}${got.stderr}`, size };
}

test('the same small model with a free N is accepted', { skip }, () => {
  const got = offline('free');
  assert.equal(got.status, 0, got.text);
  assert.ok(got.size > 0, 'a video was written');
});

test('a model fixed at N = 1 is refused at load, before any frame is written', { skip }, () => {
  const got = offline('fixed');
  assert.ok(got.status !== 0 && got.status !== null, `status ${got.status}: ${got.text}`);
  assert.ok(got.text.includes(MESSAGE), got.text);
  assert.equal(got.size, null, 'nothing was written');
});

/** Starts the engine as the app does and collects what it says until an error or the timeout. */
function underProtocol(kind) {
  return new Promise((resolve) => {
    const child = spawn(bin, [], { env: { ...process.env, CUE_EYE_MODELS: path.join(models, kind) } });
    const events = [];
    let text = '';
    const done = () => {
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolve(events);
    };
    const timer = setTimeout(done, 30000);
    child.stdout.on('data', (chunk) => {
      text += chunk;
      const lines = text.split('\n');
      text = lines.pop();
      for (const line of lines.filter(Boolean)) {
        const event = JSON.parse(line);
        events.push(event);
        if (event.ev === 'cameras') {
          const camera = event.items[0] ? event.items[0].id : 'none';
          child.stdin.write(`${JSON.stringify({ cmd: 'set', enabled: true })}\n`);
          child.stdin.write(`${JSON.stringify({ cmd: 'start', camera, width: 1280, height: 720, fps: 30, sink: 'preview' })}\n`);
        }
        if (event.ev === 'error' && event.code !== 'virtual_unavailable') done();
      }
    });
    child.on('exit', () => done());
    child.stdin.write(`${JSON.stringify({ cmd: 'list_cameras' })}\n`);
  });
}

test('under the protocol a model fixed at N = 1 answers start_failed', { skip }, async () => {
  const events = await underProtocol('fixed');
  const error = events.find((e) => e.ev === 'error');
  assert.ok(error, JSON.stringify(events));
  assert.equal(error.code, 'start_failed', JSON.stringify(events));
  assert.ok(JSON.stringify(error).includes(MESSAGE), JSON.stringify(events));
});
