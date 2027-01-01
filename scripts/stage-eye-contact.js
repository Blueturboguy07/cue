'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { pipeline } = require('node:stream/promises');

const native = 'native/eye-contact';
const stage = path.resolve(process.env.CUE_EYE_STAGE || 'build-resources/eye-contact');
const downloads = path.resolve('.cache/eye-contact/downloads');
const targetDir = path.resolve(process.env.CARGO_TARGET_DIR || path.join(native, 'target'));
const ortVersion = '1.22.0'; // ort rc.12 is built with api-21 in Cargo.toml.
const electronHeaderHashes = {
  '33.2.1': 'cd6780a3358279fecf69b71027e26085dcf3cb5e022a530878ff1f342625656b'
};
const nuget = 'https://api.nuget.org/v3-flatcontainer';

function run(command, args) {
  execFileSync(command, args, { stdio: 'inherit', windowsHide: true });
}

async function sha256(file) {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

async function archive(url, sha) {
  const file = path.join(downloads, path.basename(url));
  if (fs.existsSync(file) && await sha256(file) === sha) return file;
  const pending = file + '.download';
  try {
    run('curl', ['--fail', '--silent', '--show-error', '--location', '--retry', '3', '-o', pending, url]);
    if (await sha256(pending) !== sha) throw new Error(`SHA-256 mismatch for ${url}`);
    fs.renameSync(pending, file);
  } finally {
    fs.rmSync(pending, { force: true });
  }
  return file;
}

function cargo(manifest, target, args = []) {
  run('cargo', ['build', '--locked', '--release', '--manifest-path', manifest, '--target-dir', targetDir,
    '--target', target, ...args]);
}

function copy(from, to, files) {
  for (const [source, destination = source] of files) {
    fs.copyFileSync(path.join(from, source), path.join(to, destination));
  }
}

async function mac(temp, camera) {
  if (camera) {
    const version = require('../package-lock.json').packages['node_modules/electron'].version;
    const hash = electronHeaderHashes[version];
    if (!hash) throw new Error(`No pinned Electron headers SHA-256 for Electron ${version}. Update electronHeaderHashes in scripts/stage-eye-contact.js.`);
    const headers = await archive(`https://artifacts.electronjs.org/headers/dist/v${version}/node-v${version}-headers.tar.gz`, hash);
    run('tar', ['-xf', headers, '-C', temp]);
  }
  const name = `onnxruntime-osx-universal2-${ortVersion}`;
  const ort = await archive(`https://github.com/microsoft/onnxruntime/releases/download/v${ortVersion}/${name}.tgz`,
    'cfa6f6584d87555ed9f6e7e8a000d3947554d589efe3723b8bfa358cd263d03c');
  const library = `${name}/lib/libonnxruntime.${ortVersion}.dylib`;
  run('tar', ['-xf', ort, '-C', temp, library, `${name}/LICENSE`, `${name}/ThirdPartyNotices.txt`]);
  for (const [arch, cpu, rustCpu] of [['arm64', 'arm64', 'aarch64'], ['x64', 'x86_64', 'x86_64']]) {
    const out = path.join(stage, `darwin-${arch}`);
    const target = `${rustCpu}-apple-darwin`;
    cargo(`${native}/Cargo.toml`, target, ['--package', 'cue-eye']);
    fs.mkdirSync(out, { recursive: true });
    copy(path.join(targetDir, target, 'release'), out, [['cue-eye']]);
    copy(path.join(temp, name), out, [['LICENSE', 'ONNX-LICENSE'], ['ThirdPartyNotices.txt', 'ONNX-ThirdPartyNotices.txt']]);
    run('lipo', ['-thin', cpu, path.join(temp, library), '-output', path.join(out, 'libonnxruntime.dylib')]);
  }

  if (camera) {
    const out = path.join(stage, 'darwin-camera');
    run('bash', [`${native}/mac/build.sh`, out, 'R5R3ZS54LV']);
    run('bash', [`${native}/mac/build-activation.sh`, path.join(out, 'cue-camera-activation.node'),
      path.join(temp, 'node_headers', 'include', 'node')]);
  }
}

async function windows(temp, camera) {
  const ort = await archive(`${nuget}/microsoft.ml.onnxruntime.directml/${ortVersion}/microsoft.ml.onnxruntime.directml.${ortVersion}.nupkg`,
    '29f9872d786236b79aa83f94482f3a17c14297e4833768d6d0ed4883ee732e60');
  const dml = await archive(`${nuget}/microsoft.ai.directml/1.15.4/microsoft.ai.directml.1.15.4.nupkg`,
    '4e7cb7ddce8cf837a7a75dc029209b520ca0101470fcdf275c1f49736a3615b9');
  // Windows' bsdtar reads NuGet ZIPs. Git Bash can put GNU tar earlier on PATH.
  const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
  const dir = 'runtimes/win-x64/native';
  run(tar, ['-xf', ort, '-C', temp, `${dir}/onnxruntime.dll`, `${dir}/onnxruntime_providers_shared.dll`,
    'LICENSE', 'ThirdPartyNotices.txt']);
  const directML = path.join(temp, 'directml');
  fs.mkdirSync(directML);
  run(tar, ['-xf', dml, '-C', directML, 'bin/x64-win/DirectML.dll', 'LICENSE.txt', 'LICENSE-CODE.txt',
    'ThirdPartyNotices.txt']);

  const out = path.join(stage, 'win32-x64');
  const target = 'x86_64-pc-windows-msvc';
  cargo(`${native}/Cargo.toml`, target, ['--package', 'cue-eye']);
  fs.mkdirSync(out, { recursive: true });
  copy(path.join(targetDir, target, 'release'), out, [['cue-eye.exe']]);
  copy(path.join(temp, dir), out, [['onnxruntime.dll'], ['onnxruntime_providers_shared.dll']]);
  copy(temp, out, [['LICENSE', 'ONNX-LICENSE'], ['ThirdPartyNotices.txt', 'ONNX-ThirdPartyNotices.txt']]);
  copy(directML, out, [['bin/x64-win/DirectML.dll', 'DirectML.dll'], ['LICENSE.txt', 'DirectML-LICENSE.txt'],
    ['LICENSE-CODE.txt', 'DirectML-LICENSE-CODE.txt'], ['ThirdPartyNotices.txt', 'DirectML-ThirdPartyNotices.txt']]);

  if (camera) {
    cargo(`${native}/win/Cargo.toml`, target);
    copy(path.join(targetDir, target, 'release'), out, [['cue_camera_windows.dll'], ['cue-camera-register.exe']]);
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--camera')) throw new Error('Usage: node scripts/stage-eye-contact.js [--camera]');
  const prepare = { darwin: mac, win32: windows }[process.platform];
  if (!prepare) throw new Error('Eye contact staging requires macOS or Windows.');
  fs.mkdirSync(downloads, { recursive: true });
  const temp = fs.mkdtempSync(path.join(downloads, 'extract-'));
  try {
    await prepare(temp, args.includes('--camera'));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
