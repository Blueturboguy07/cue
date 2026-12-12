// The macOS release pipeline after blind test r2: ONE universal app (arm64 + x86_64) with the local
// Whisper runtime, released as cue-<version>-mac-universal.zip (publik-build.yml builds and checks it,
// scripts/publik-release.sh signs, notarizes and zips it).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const { macCMakeOptions } = require('../scripts/prepare-whisper-runtime');

function loadBuilderConfig(env) {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, env);
    delete require.cache[require.resolve('../electron-builder.cjs')];
    return require('../electron-builder.cjs');
  } finally {
    process.env = saved;
    delete require.cache[require.resolve('../electron-builder.cjs')];
  }
}

// ---- macOS: the whisper.cpp build of each slice ------------------------------------------

test('x86_64 slice: built for every Intel Mac on macOS 10.15+ (Ivy Bridge: AVX and F16C, no AVX2/FMA/BMI2)', () => {
  const options = macCMakeOptions('x86_64');
  for (const option of [
    '-DCMAKE_OSX_ARCHITECTURES=x86_64', '-DCMAKE_OSX_DEPLOYMENT_TARGET=10.15', '-DGGML_NATIVE=OFF',
    '-DGGML_SSE42=ON', '-DGGML_AVX=ON', '-DGGML_F16C=ON',
    '-DGGML_AVX2=OFF', '-DGGML_FMA=OFF', '-DGGML_BMI2=OFF', '-DGGML_AVX512=OFF',
    '-DGGML_METAL=OFF', '-DGGML_BLAS=OFF', '-DBUILD_SHARED_LIBS=OFF', '-DGGML_OPENMP=OFF'
  ]) assert.ok(options.includes(option), `missing ${option}`);
  // GGML_NATIVE=OFF alone turns AVX2/FMA/BMI2 ON in ggml's CMakeLists (INS_ENB): each must be explicit.
  assert.ok(!options.some((o) => /-DGGML_(AVX2|FMA|BMI2|AVX512)=ON/.test(o)));
});

test('arm64 slice: macOS 11.0, Metal on, and no BLAS backend (its new-LAPACK symbols need macOS 13.3)', () => {
  const options = macCMakeOptions('arm64');
  for (const option of [
    '-DCMAKE_OSX_ARCHITECTURES=arm64', '-DCMAKE_OSX_DEPLOYMENT_TARGET=11.0', '-DGGML_NATIVE=OFF',
    '-DGGML_METAL=ON', '-DGGML_METAL_EMBED_LIBRARY=ON', '-DGGML_BLAS=OFF', '-DBUILD_SHARED_LIBS=OFF'
  ]) assert.ok(options.includes(option), `missing ${option}`);
  assert.throws(() => macCMakeOptions('universal'), /No macOS whisper.cpp build/);
});

test('the runtime manifest still has one source target per slice (the universal app merges them)', () => {
  const { getRuntimeTarget } = require('../src/whisper-runtime-manifest');
  assert.equal(getRuntimeTarget('darwin', 'x64').sourceArchitecture, 'x86_64');
  assert.equal(getRuntimeTarget('darwin', 'arm64').sourceArchitecture, 'arm64');
  // The app looks for resources/whisper-runtime/whisper-server on both CPUs (src/whisper-runtime.js).
  assert.equal(getRuntimeTarget('darwin', 'x64').executable, 'whisper-server');
  assert.equal(getRuntimeTarget('darwin', 'arm64').executable, 'whisper-server');
});

// ---- electron-builder.cjs ---------------------------------------------------------------

test('electron-builder: the mac target is one universal zip', () => {
  const config = loadBuilderConfig({});
  assert.deepEqual(config.mac.target, [{ target: 'zip', arch: ['universal'] }]);
  assert.equal(config.asar, false, '@electron/universal compares the plain app folders; an asar would need mergeASARs');
});

// ---- publik-build.yml and publik-release.sh agree ---------------------------------------

test('publik-build.yml: the mac job builds the universal app WITH the Whisper runtime and checks it', () => {
  const workflow = read('.github/workflows/publik-build.yml');
  const mac = workflow.slice(workflow.indexOf('\n  macos:'), workflow.indexOf('\n  windows:'));
  assert.match(mac, /CUE_BUNDLE_WHISPER: '1'\s+run: npx electron-builder --mac dir --universal/);
  assert.match(mac, /bash \.github\/scripts\/mac-universal-check\.sh "\$PWD\/dist\/mac-universal\/cue\.app"/);
  assert.match(mac, /publik-self-test\.cjs cue "\$PWD\/dist\/mac-universal\/cue\.app\/Contents\/MacOS\/cue"/);
  assert.match(mac, /name: mac-universal-unsigned-app\s+path: cue-\*-mac-universal-unsigned-app\.zip/);
  assert.match(mac, /ditto -c -k --keepParent "\$app" "cue-\$version-mac-universal-unsigned-app\.zip"/);
  assert.doesNotMatch(mac, /mac-(x64|arm64)-unsigned-app/);
});

test('publik-release.sh: one universal zip, from the artifact the mac job uploads', () => {
  const script = read('scripts/publik-release.sh');
  assert.match(script, /^ARCHES="universal"$/m);
  assert.match(script, /mac_zip\(\) \{ echo "\$APP-\$VERSION-mac-\$1\.zip"; \}/);
  assert.match(script, /gh run download "\$RUN" -R "\$REPO" -n "mac-\$ARCH-unsigned-app"/);
  assert.match(script, /ditto -x -k "\$D\/artifact\/\$APP-\$VERSION-mac-\$ARCH-unsigned-app\.zip"/);
  // Both CPUs in the main binary and in every whisper runtime file, each signed with the hardened runtime.
  assert.match(script, /^MAC_ARCHS_WANT="arm64 x86_64"/m);
  assert.match(script, /rt="\$app\/Contents\/Resources\/whisper-runtime"/);
  assert.match(script, /grep -q '\^Timestamp=' <<<"\$fdv"/);
  // The app token of the LAST release: its universal zip, or the arm64 zip of a release before the switch.
  assert.match(script, /"\$APP-\$LAST_VERSION-mac-universal\.zip" "\$APP-\$LAST_VERSION-mac-arm64\.zip"/);
  const syntax = spawnSync('bash', ['-n', path.join(ROOT, 'scripts', 'publik-release.sh')], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});

test('the CI check script and the release script are valid bash', () => {
  for (const file of ['.github/scripts/mac-universal-check.sh', 'scripts/publik-release.sh']) {
    const r = spawnSync('bash', ['-n', path.join(ROOT, file)], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${file}: ${r.stderr}`);
  }
});

// ---- the feed of a universal release ----------------------------------------------------

test('latest-mac.yml of a universal release names the one universal zip (electron-updater takes it on both CPUs)', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-feed-universal-'));
  const zip = path.join(d, 'cue-9.9.9-mac-universal.zip');
  fs.writeFileSync(zip, crypto.randomBytes(900));
  const base = 'https://github.com/Blueturboguy07/cue/releases/download/v9.9.9/';
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'publik-update-feed.cjs'), 'write', '--app', 'cue', '--version', '9.9.9',
    '--download-base', base, '--mac-zip', zip, '--out', path.join(d, 'feed')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const feed = fs.readFileSync(path.join(d, 'feed', 'latest-mac.yml'), 'utf8');
  const urls = [...feed.matchAll(/^ {2}- url: '([^']+)'$/gm)].map((m) => m[1]);
  assert.deepEqual(urls, [`${base}cue-9.9.9-mac-universal.zip`]);
  assert.match(feed, new RegExp(`^path: '${base.replace(/[.]/g, '\\.')}cue-9\\.9\\.9-mac-universal\\.zip'$`, 'm'));
  assert.doesNotMatch(feed, /arm64/, 'no "arm64" in the name: electron-updater on an Intel Mac would skip it');
});
