const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
// electron-builder's Arch enum, inlined rather than imported: `builder-util` is a
// transitive dependency of electron-builder, not a declared one, so requiring it made
// this script (and its test) fail wherever electron-builder is not installed.
const Arch = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal',
               ia32: 0, x64: 1, armv7l: 2, arm64: 3, universal: 4 };

// Regression test for cue-windows-whisper-runtime-missing: packaged Windows
// (and Linux) installers shipped without resources/whisper-runtime, so local
// Whisper transcription always reported "The packaged Whisper runtime for
// win32-x64 is missing." — even though the README promises "Packaged builds
// include a pinned whisper.cpp runtime." Root cause: scripts/after-pack.js's
// bundling step was gated entirely behind CUE_BUNDLE_WHISPER=1, which no
// build script or CI workflow (dist:win, dist:linux, release.yml) ever set.
//
// Windows/Linux fetch a checksum-verified upstream release archive over the
// network only (no local toolchain), so they must bundle by default. macOS
// builds from source with cmake and a source-archive checksum that is known
// to be fragile (see whisper-runtime-manifest.js), so it stays opt-in; the
// release build (publik-build.yml) opts in and builds ONE universal app.
//
// Blind test r2 ("local transcription cannot run" on arm64 and on Intel): the
// macOS runtime also went to <appOutDir>/resources/whisper-runtime, which is
// OUTSIDE cue.app, so even an opted-in build had no runtime inside the app.

let capturedPrepareCalls = [];
let capturedShareCalls = [];
const originalModuleLoad = Module._load;

Module._load = function loadWithPrepareWhisperStub(request, parent, isMain) {
  if (request === './prepare-whisper-runtime' || request === '../scripts/prepare-whisper-runtime') {
    return {
      prepareWhisperRuntime: async (options) => {
        capturedPrepareCalls.push(options);
        // Stand-in for the copied runtime: the per-arch cache's runtime.json names its own target.
        await fs.promises.mkdir(options.outputDirectory, { recursive: true });
        await fs.promises.writeFile(path.join(options.outputDirectory, 'runtime.json'),
          JSON.stringify({ name: 'whisper.cpp', version: '1.9.1', target: `${options.platform}-${options.architecture}` }));
      }
    };
  }
  if (request === './build-mac-share') {
    // cue_share.node (owner D1) needs clang and lipo; its own test covers them.
    return {
      FILE_NAME: 'cue_share.node',
      buildMacShare: (options) => { capturedShareCalls.push({ kind: 'build', ...options }); },
      checkUniversalMacShare: (directory) => { capturedShareCalls.push({ kind: 'check', directory }); }
    };
  }
  return originalModuleLoad.call(this, request, parent, isMain);
};

delete require.cache[require.resolve('../scripts/after-pack.js')];
const afterPack = require('../scripts/after-pack.js');

test.after(() => {
  Module._load = originalModuleLoad;
  delete require.cache[require.resolve('../scripts/after-pack.js')];
});

const AZURE_NAMES = ['AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_TENANT_ID', 'AZURE_SIGNING_ENDPOINT', 'AZURE_SIGNING_ACCOUNT', 'AZURE_SIGNING_PROFILE'];
let savedAzure = {};

function fakeContext(nodeName, archName, appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-after-pack-'))) {
  const archNumber = Number(Object.keys(Arch).find((key) => Arch[key] === archName));
  return {
    packager: { platform: { nodeName }, appInfo: { productFilename: 'cue' } },
    arch: archNumber,
    appOutDir
  };
}

test.beforeEach(() => {
  capturedPrepareCalls = [];
  capturedShareCalls = [];
  delete process.env.CUE_BUNDLE_WHISPER;
  savedAzure = {};
  for (const name of AZURE_NAMES) { savedAzure[name] = process.env[name]; delete process.env[name]; }
});

test.afterEach(() => {
  for (const name of AZURE_NAMES) {
    if (savedAzure[name] === undefined) delete process.env[name]; else process.env[name] = savedAzure[name];
  }
});

test.after(() => {
  delete process.env.CUE_BUNDLE_WHISPER;
});

test('bundles the checksum-verified archive runtime by default on win32-x64', async () => {
  const context = fakeContext('win32', 'x64');
  await afterPack(context);
  assert.equal(capturedPrepareCalls.length, 1);
  assert.equal(capturedPrepareCalls[0].platform, 'win32');
  assert.equal(capturedPrepareCalls[0].architecture, 'x64');
  assert.equal(capturedPrepareCalls[0].outputDirectory, path.join(context.appOutDir, 'resources', 'whisper-runtime'));
});

test('bundles the checksum-verified archive runtime by default on linux-x64', async () => {
  await afterPack(fakeContext('linux', 'x64'));
  assert.equal(capturedPrepareCalls.length, 1);
});

test('does not bundle the from-source macOS runtime by default (needs cmake/Xcode)', async () => {
  await afterPack(fakeContext('darwin', 'arm64'));
  assert.equal(capturedPrepareCalls.length, 0);
  await afterPack(fakeContext('darwin', 'universal'));
  assert.equal(capturedPrepareCalls.length, 0);
});

test('CUE_BUNDLE_WHISPER=1 still opts macOS in explicitly', async () => {
  process.env.CUE_BUNDLE_WHISPER = '1';
  await afterPack(fakeContext('darwin', 'x64'));
  assert.equal(capturedPrepareCalls.length, 1);
});

test('CUE_BUNDLE_WHISPER=0 still opts win32 out explicitly (fast local pack)', async () => {
  process.env.CUE_BUNDLE_WHISPER = '0';
  await afterPack(fakeContext('win32', 'x64'));
  assert.equal(capturedPrepareCalls.length, 0);
});

test('macOS: the runtime goes INSIDE cue.app (Contents/Resources), where process.resourcesPath points', async () => {
  process.env.CUE_BUNDLE_WHISPER = '1';
  const context = fakeContext('darwin', 'arm64');
  await afterPack(context);
  assert.equal(capturedPrepareCalls[0].outputDirectory,
    path.join(context.appOutDir, 'cue.app', 'Contents', 'Resources', 'whisper-runtime'));
});

test('macOS: electron-builder\'s own getResourcesDir() wins when the packager has it', async () => {
  process.env.CUE_BUNDLE_WHISPER = '1';
  const context = fakeContext('darwin', 'arm64');
  const resources = path.join(context.appOutDir, 'Some.app', 'Contents', 'Resources');
  context.packager.getResourcesDir = (appOutDir) => {
    assert.equal(appOutDir, context.appOutDir);
    return resources;
  };
  await afterPack(context);
  assert.equal(capturedPrepareCalls[0].outputDirectory, path.join(resources, 'whisper-runtime'));
});

test('macOS universal: the x64 and arm64 passes leave byte-identical runtime.json files (@electron/universal needs that)', async () => {
  process.env.CUE_BUNDLE_WHISPER = '1';
  const x64 = fakeContext('darwin', 'x64');
  const arm64 = fakeContext('darwin', 'arm64');
  await afterPack(x64);
  await afterPack(arm64);
  assert.deepEqual(capturedPrepareCalls.map((c) => c.architecture), ['x64', 'arm64']);
  const read = (context) => fs.readFileSync(path.join(context.appOutDir, 'cue.app', 'Contents', 'Resources', 'whisper-runtime', 'runtime.json'));
  assert.deepEqual(read(x64), read(arm64));
  assert.equal(JSON.parse(read(x64)).target, 'darwin');
});

function universalRuntime() {
  const context = fakeContext('darwin', 'universal');
  const runtime = path.join(context.appOutDir, 'cue.app', 'Contents', 'Resources', 'whisper-runtime');
  fs.mkdirSync(runtime, { recursive: true });
  // A 64-bit fat Mach-O header is enough for the magic check; lipo is replaced in the tests below.
  fs.writeFileSync(path.join(runtime, 'whisper-server'), Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2]));
  fs.writeFileSync(path.join(runtime, 'libextra.dylib'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1]));
  fs.writeFileSync(path.join(runtime, 'whisper.cpp.LICENSE'), 'MIT');
  fs.writeFileSync(path.join(runtime, 'runtime.json'), '{}');
  return { context, runtime };
}

test('macOS universal pass: every Mach-O file of the runtime must carry arm64 and x86_64', async () => {
  const { runtime } = universalRuntime();
  const seen = [];
  await afterPack.finishUniversalMacRuntime(runtime, {
    readArchitectures: (file) => { seen.push(path.basename(file)); return ['x86_64', 'arm64']; }
  });
  assert.deepEqual(seen.sort(), ['libextra.dylib', 'whisper-server']);
  const manifest = JSON.parse(fs.readFileSync(path.join(runtime, 'runtime.json'), 'utf8'));
  assert.equal(manifest.target, 'darwin-universal');
  assert.deepEqual(manifest.architectures, ['arm64', 'x86_64']);

  await assert.rejects(
    afterPack.finishUniversalMacRuntime(runtime, {
      readArchitectures: (file) => (path.basename(file) === 'libextra.dylib' ? ['arm64'] : ['x86_64', 'arm64'])
    }),
    /libextra\.dylib in the universal app has arm64, not x86_64/
  );
});

test('macOS universal pass: a missing whisper-server fails the build (no silent app without local Whisper)', async () => {
  const { runtime } = universalRuntime();
  fs.rmSync(path.join(runtime, 'whisper-server'));
  await assert.rejects(afterPack.finishUniversalMacRuntime(runtime, { readArchitectures: () => ['arm64', 'x86_64'] }), /has no .*whisper-server/);
});

test('macOS universal pass: the hook itself never asks for a "darwin-universal" runtime target', async () => {
  process.env.CUE_BUNDLE_WHISPER = '1';
  const { context } = universalRuntime();
  // The fake files are not real Mach-O, so lipo fails; the point is that getRuntimeTarget does not throw first.
  await assert.rejects(afterPack(context), (error) => !/not packaged for darwin-universal/.test(error.message));
  assert.equal(capturedPrepareCalls.length, 0);
});

test('Windows: with all six Azure variables, the runtime .exe and .dll files are signed; nothing else is', async () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-win-runtime-'));
  for (const name of ['whisper-server.exe', 'ggml.dll', 'whisper.DLL', 'runtime.json', 'whisper.cpp.LICENSE']) {
    fs.writeFileSync(path.join(runtime, name), 'x');
  }
  const signed = [];
  const names = await afterPack.signWindowsRuntime(runtime, { sign: (file) => signed.push(path.basename(file)) });
  assert.deepEqual(signed.sort(), ['ggml.dll', 'whisper-server.exe', 'whisper.DLL']);
  assert.deepEqual(names.sort(), signed.sort());

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-win-runtime-'));
  await assert.rejects(afterPack.signWindowsRuntime(empty, { sign: () => {} }), /No \.exe or \.dll to sign/);
});

test('Windows: without the Azure variables the after-pack hook signs nothing (the unsigned build of today)', async () => {
  const context = fakeContext('win32', 'x64');
  await afterPack(context); // signing would try to run trusted-signing-cli and throw
  assert.equal(capturedPrepareCalls.length, 1);
});

test('macOS: every pack builds cue_share.node for its own CPU; the universal pass checks both (owner D1)', async () => {
  const arm64 = fakeContext('darwin', 'arm64');
  await afterPack(arm64);
  await afterPack(fakeContext('darwin', 'x64'));
  const universal = fakeContext('darwin', 'universal');
  await afterPack(universal);
  await afterPack(fakeContext('win32', 'x64'));
  await afterPack(fakeContext('linux', 'x64'));
  assert.deepEqual(capturedShareCalls.map((c) => c.kind === 'build' ? `build ${c.architectures.join(',')}` : 'check'), ['build arm64', 'build x64', 'check']);
  assert.equal(capturedShareCalls[0].outputDirectory, path.join(arm64.appOutDir, 'cue.app', 'Contents', 'Resources', 'cue-share'));
  assert.equal(capturedShareCalls[2].directory, path.join(universal.appOutDir, 'cue.app', 'Contents', 'Resources', 'cue-share'));
});
