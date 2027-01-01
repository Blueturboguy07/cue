const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const windowsCameraVersion = require('../src/windows-camera-version');
const { azureSigningConfigured, signFile } = require('./win-azure-sign');

const platforms = {
  darwin: {
    archs: { 1: 'x64', 3: 'arm64', 4: 'universal' },
    required: ['cue-eye', 'libonnxruntime.dylib'],
    optional: ['ffmpeg', 'ffprobe']
  },
  win32: {
    archs: { 1: 'x64' },
    required: ['cue-eye.exe', 'onnxruntime.dll'],
    optional: ['ffmpeg.exe', 'ffprobe.exe', 'DirectML.dll', 'onnxruntime_providers_shared.dll']
  }
};
const notices = ['ONNX-LICENSE', 'ONNX-ThirdPartyNotices.txt', 'DirectML-LICENSE.txt', 'DirectML-LICENSE-CODE.txt', 'DirectML-ThirdPartyNotices.txt'];
const extensionName = 'com.cue.overlay.camera.systemextension';
const activationName = 'cue-camera-activation.node';
const models = ['face_detector.onnx', 'face_landmarks_detector.onnx', 'eye_warp.onnx', 'LICENSE', 'SOURCES.md'];
// The drawing model takes the place of the warp when it is there.
const optionalModels = ['eye_draw.onnx', 'eye_draw_light.onnx'];

function requireFile(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) {
    throw new Error(`Cannot package Eye contact: missing or empty ${file}. See docs/eye-contact/APP.md for staging instructions.`);
  }
}

function checkMacSlices(file, expected) {
  let archs;
  try {
    archs = execFileSync('lipo', ['-archs', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s+/);
  } catch {
    throw new Error(`Cannot package Eye contact: ${file} must be a macOS binary.`);
  }
  if (!expected.every((arch) => archs.includes(arch))) {
    throw new Error(`Cannot package Eye contact: ${file} must contain ${expected.join(' and ')}.`);
  }
}

function packageMacCamera(resources, stage, arch) {
  const source = path.join(stage, 'darwin-camera');
  const extensions = path.join(resources, '..', 'Library', 'SystemExtensions');
  const bundle = path.join(extensions, extensionName);
  const addon = path.join(resources, activationName);
  if (arch !== 'universal') {
    const stagedBundle = path.join(source, extensionName);
    requireFile(path.join(stagedBundle, 'Contents', 'Info.plist'));
    requireFile(path.join(source, activationName));
    fs.mkdirSync(extensions, { recursive: true });
    fs.cpSync(stagedBundle, bundle, { recursive: true });
    fs.copyFileSync(path.join(source, activationName), addon);
  }
  requireFile(path.join(bundle, 'Contents', 'Info.plist'));
  checkMacSlices(path.join(bundle, 'Contents', 'MacOS', 'com.cue.overlay.camera'), ['arm64', 'x86_64']);
  checkMacSlices(addon, ['arm64', 'x86_64']);
}

function packageWindowsCamera(input, resources) {
  const register = 'cue-camera-register.exe';
  const dll = 'cue_camera_windows.dll';
  const msi = 'cue-camera-support-x64.msi';
  for (const name of [dll, register]) requireFile(path.join(input, name));
  const out = path.join(resources, 'cue-camera');
  fs.mkdirSync(out, { recursive: true });
  const signedDll = path.join(out, dll);
  fs.copyFileSync(path.join(input, dll), signedDll);
  fs.copyFileSync(path.join(input, register), path.join(out, register));
  try {
    signFile(signedDll);
    signFile(path.join(out, register));
    execFileSync('wix', ['build', '-arch', 'x64', '-d', `CameraVersion=${windowsCameraVersion}`,
      '-d', `CameraDllPath=${signedDll}`, '-o', path.join(out, msi),
      path.join(__dirname, '../native/eye-contact/win/cue-camera.wxs')], { stdio: 'inherit', windowsHide: true });
    signFile(path.join(out, msi));
  } finally {
    fs.rmSync(signedDll, { force: true });
    fs.rmSync(path.join(out, 'cue-camera-support-x64.wixpdb'), { force: true });
  }
}

function packageEyeContact(context) {
  const platform = context.packager.platform.nodeName;
  const target = platforms[platform];
  if (!target) return;
  const arch = target.archs[context.arch] || context.arch;
  const resources = context.packager.getResourcesDir(context.appOutDir);
  const out = path.join(resources, 'eye-contact');
  const stage = path.resolve(process.env.CUE_EYE_STAGE || 'build-resources/eye-contact');
  const input = path.join(stage, `${platform}-${arch}`);
  const source = arch === 'universal' ? out : input;
  const added = target.optional.filter((file) => fs.existsSync(path.join(source, file)));
  const binaries = [...target.required, ...added];
  const modelSource = arch === 'universal' ? path.join(out, 'models') :
    path.join(__dirname, '..', 'native', 'eye-contact', 'models');

  for (const name of binaries) {
    const file = path.join(source, name);
    requireFile(file);
    if (platform === 'darwin') {
      checkMacSlices(file, arch === 'universal' ? ['arm64', 'x86_64'] : [arch === 'x64' ? 'x86_64' : arch]);
    }
  }
  for (const name of models) requireFile(path.join(modelSource, name));
  const shipped = [...models, ...optionalModels.filter((file) => fs.existsSync(path.join(modelSource, file)))];
  if (process.env.CUE_EYE_CAMERA === '1' && platform === 'darwin') packageMacCamera(resources, stage, arch);
  if (arch === 'universal') return;

  fs.mkdirSync(path.join(out, 'models'), { recursive: true });
  for (const name of binaries) {
    const destination = path.join(out, name);
    fs.copyFileSync(path.join(input, name), destination);
    if (platform === 'darwin' && !name.endsWith('.dylib')) fs.chmodSync(destination, 0o755);
    if (platform === 'win32' && azureSigningConfigured()) signFile(destination);
  }
  for (const name of shipped) fs.copyFileSync(path.join(modelSource, name), path.join(out, 'models', name));
  for (const name of notices) {
    if (fs.existsSync(path.join(input, name))) fs.copyFileSync(path.join(input, name), path.join(out, name));
  }
  if (process.env.CUE_EYE_CAMERA === '1' && platform === 'win32') {
    if (!azureSigningConfigured()) throw new Error('Windows camera support requires Azure Artifact Signing.');
    packageWindowsCamera(input, resources);
  }
}

module.exports = packageEyeContact;
