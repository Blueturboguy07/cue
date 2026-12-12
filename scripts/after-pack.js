const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
// electron-builder's Arch enum, inlined rather than imported: `builder-util` is a
// transitive dependency of electron-builder, not a declared one, so requiring it made
// this script (and its test) fail wherever electron-builder is not installed.
const Arch = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal',
               ia32: 0, x64: 1, armv7l: 2, arm64: 3, universal: 4 };
const { prepareWhisperRuntime } = require('./prepare-whisper-runtime');
const macShare = require('./build-mac-share');
const azureSigning = require('./win-azure-sign');
const { getRuntimeTarget, WHISPER_CPP_VERSION } = require('../src/whisper-runtime-manifest');

const RUNTIME_MANIFEST_FILENAME = 'runtime.json';
// The CPU types that one universal cue.app must carry in every native file of its whisper runtime.
const MAC_UNIVERSAL_ARCHITECTURES = Object.freeze(['arm64', 'x86_64']);

/** Add the matching native runtime after Electron has assembled each target.
 *
 * On by default for Windows and Linux: those targets fetch a checksum-verified
 * upstream release archive over the network only, no local toolchain, so
 * every packaged Windows/Linux build ships local transcription, matching what
 * the README promises ("Packaged builds include a pinned whisper.cpp
 * runtime"). macOS instead builds whisper.cpp from source with cmake, which
 * needs Xcode command-line tools and a slower, toolchain-dependent build —
 * and its pinned source-archive checksum is the fragile one (see the note in
 * whisper-runtime-manifest.js) — so macOS stays opt-in via CUE_BUNDLE_WHISPER=1
 * to keep `npm run dist:mac`/`dist` from suddenly requiring a local C++
 * toolchain. The release build (.github/workflows/publik-build.yml) sets it.
 * Set CUE_BUNDLE_WHISPER=0 to skip bundling on Windows/Linux too (a faster pack
 * for local iteration).
 *
 * macOS universal app (`electron-builder --mac --universal`): electron-builder packs
 * an x64 app and an arm64 app first and calls this hook for each of them, then
 * @electron/universal merges the two apps (lipo for every Mach-O file that differs;
 * every other file must be byte-identical), then it calls this hook again with the
 * arch "universal". So:
 *   - x64 and arm64 pass: build that slice of whisper-server and write an
 *     arch-neutral runtime.json (the same bytes in both apps);
 *   - universal pass: check that whisper-server and every other Mach-O file of the
 *     runtime carry both arm64 and x86_64, then record that in runtime.json.
 */
module.exports = async function afterPack(context) {
  const platform = context.packager.platform.nodeName;
  const architecture = typeof context.arch === 'number' ? Arch[context.arch] : context.arch;
  if (!platform || !architecture) throw new Error('electron-builder did not provide a runtime target.');

  const universalMac = platform === 'darwin' && architecture === 'universal';
  // cue_share.node (owner D1: the menu bar item stays out of screen shares). Every macOS build has it,
  // whisper runtime or not: one slice per packed app, joined by @electron/universal (lipo), checked here.
  if (platform === 'darwin') {
    const shareDirectory = path.join(resourcesDirectory(context, platform), 'cue-share');
    if (universalMac) macShare.checkUniversalMacShare(shareDirectory);
    else macShare.buildMacShare({ architectures: [architecture], outputDirectory: shareDirectory });
  }
  const target = universalMac ? null : getRuntimeTarget(platform, architecture);
  const explicitChoice = process.env.CUE_BUNDLE_WHISPER;
  const bundleWhisper = explicitChoice ? explicitChoice !== '0' : (target ? target.kind === 'archive' : false);
  if (!bundleWhisper) {
    console.log('[cue] Skipping the bundled whisper runtime (set CUE_BUNDLE_WHISPER=1 to include it on this platform).');
    return;
  }

  const outputDirectory = path.join(resourcesDirectory(context, platform), 'whisper-runtime');
  if (universalMac) {
    await finishUniversalMacRuntime(outputDirectory);
    return;
  }
  await prepareWhisperRuntime({ platform, architecture, outputDirectory });
  if (platform === 'darwin') {
    await writeRuntimeManifest(outputDirectory, { target: 'darwin' });
  }
  if (platform === 'win32' && azureSigning.azureSigningConfigured()) {
    // electron-builder signs cue.exe, the uninstaller and the installer itself (electron-builder.cjs),
    // but not the files this hook adds. Sign them here, before the installer packs them.
    await signWindowsRuntime(outputDirectory);
  }
};

/** Sign every .exe and .dll of the Windows whisper runtime (only called when Azure signing is configured). */
async function signWindowsRuntime(runtimeDirectory, { sign = azureSigning.signFile } = {}) {
  const entries = await fs.promises.readdir(runtimeDirectory, { withFileTypes: true });
  const signed = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(exe|dll)$/i.test(entry.name)) continue;
    sign(path.join(runtimeDirectory, entry.name));
    signed.push(entry.name);
  }
  if (!signed.length) throw new Error(`No .exe or .dll to sign in ${runtimeDirectory}.`);
  return signed;
}

/** The Resources folder of the packed app: inside cue.app on macOS, `resources/` elsewhere. */
function resourcesDirectory(context, platform) {
  if (typeof context.packager.getResourcesDir === 'function') {
    return context.packager.getResourcesDir(context.appOutDir);
  }
  if (platform === 'darwin') {
    const productFilename = (context.packager.appInfo && context.packager.appInfo.productFilename) || 'cue';
    return path.join(context.appOutDir, `${productFilename}.app`, 'Contents', 'Resources');
  }
  return path.join(context.appOutDir, 'resources');
}

async function writeRuntimeManifest(runtimeDirectory, fields) {
  await fs.promises.writeFile(path.join(runtimeDirectory, RUNTIME_MANIFEST_FILENAME), JSON.stringify({
    name: 'whisper.cpp',
    version: WHISPER_CPP_VERSION,
    ...fields
  }, null, 2));
}

const MACH_O_MAGICS = new Set([
  0xfeedface, 0xcefaedfe, // 32-bit
  0xfeedfacf, 0xcffaedfe, // 64-bit
  0xcafebabe, 0xbebafeca  // universal (fat)
]);

async function isMachO(filePath) {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buffer, 0, 4, 0);
    return bytesRead === 4 && MACH_O_MAGICS.has(buffer.readUInt32BE(0));
  } finally {
    await handle.close();
  }
}

function lipoArchitectures(filePath) {
  return execFileSync('lipo', ['-archs', filePath], { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean);
}

/** Check the merged runtime of a universal app: every Mach-O file has every architecture. */
async function finishUniversalMacRuntime(runtimeDirectory, { readArchitectures = lipoArchitectures } = {}) {
  const executablePath = path.join(runtimeDirectory, 'whisper-server');
  if (!fs.existsSync(executablePath)) {
    throw new Error(`The universal app has no ${executablePath}: the x64 and arm64 passes did not bundle the whisper runtime.`);
  }
  const entries = await fs.promises.readdir(runtimeDirectory, { withFileTypes: true });
  const machOFiles = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filePath = path.join(runtimeDirectory, entry.name);
    if (await isMachO(filePath)) machOFiles.push(filePath);
  }
  if (!machOFiles.includes(executablePath)) throw new Error(`${executablePath} is not a Mach-O file.`);
  for (const filePath of machOFiles) {
    const architectures = readArchitectures(filePath);
    const missing = MAC_UNIVERSAL_ARCHITECTURES.filter((name) => !architectures.includes(name));
    if (missing.length) {
      throw new Error(`${path.basename(filePath)} in the universal app has ${architectures.join(' ') || 'no architecture'}, not ${missing.join(' ')}.`);
    }
  }
  await writeRuntimeManifest(runtimeDirectory, { target: 'darwin-universal', architectures: [...MAC_UNIVERSAL_ARCHITECTURES] });
  console.log(`[cue] Universal whisper runtime: ${machOFiles.map((filePath) => path.basename(filePath)).join(', ')} carry ${MAC_UNIVERSAL_ARCHITECTURES.join(' and ')}.`);
}

module.exports.finishUniversalMacRuntime = finishUniversalMacRuntime;
module.exports.signWindowsRuntime = signWindowsRuntime;
module.exports.resourcesDirectory = resourcesDirectory;
module.exports.MAC_UNIVERSAL_ARCHITECTURES = MAC_UNIVERSAL_ARCHITECTURES;
