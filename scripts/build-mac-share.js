// Builds native/mac-share/cue_share.m into cue_share.node with clang (Xcode command-line tools), see that file.
//
//   scripts/after-pack.js       one slice per packed app (x64 → x86_64, arm64 → arm64) into
//                               cue.app/Contents/Resources/cue-share/; @electron/universal joins them with lipo
//   node scripts/build-mac-share.js
//                               a universal copy in native/mac-share/build/ for `npm start` on a Mac
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SOURCE = path.join(__dirname, '..', 'native', 'mac-share', 'cue_share.m');
const FILE_NAME = 'cue_share.node';
// electron-builder arch → clang -arch and the lowest macOS of that slice (Electron 33: 10.15 on Intel, 11 on Apple silicon).
const SLICES = Object.freeze({ x64: { arch: 'x86_64', min: '10.15' }, arm64: { arch: 'arm64', min: '11.0' } });

function clangArgs(architectures, output) {
  const args = ['-bundle', '-undefined', 'dynamic_lookup', '-fobjc-arc', '-O2', '-framework', 'AppKit', '-framework', 'CoreGraphics'];
  for (const a of architectures) {
    const s = SLICES[a];
    if (!s) throw new Error(`cue_share.node: no macOS slice for the architecture "${a}".`);
    args.push('-arch', s.arch);
  }
  // One deployment target for the whole file: the lowest of its slices (arm64 accepts 10.15 and makes it 11.0).
  const min = architectures.map((a) => SLICES[a].min).sort()[0];
  args.push(`-mmacosx-version-min=${min}`, '-o', output, SOURCE);
  return args;
}

function buildMacShare({ architectures, outputDirectory, run = execFileSync }) {
  fs.mkdirSync(outputDirectory, { recursive: true });
  const output = path.join(outputDirectory, FILE_NAME);
  run('clang', clangArgs(architectures, output), { stdio: 'inherit' });
  return output;
}

function lipoArchitectures(file) {
  return execFileSync('lipo', ['-archs', file], { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean);
}

/** The universal app's cue_share.node must carry both CPU types (@electron/universal joined the two slices). */
function checkUniversalMacShare(outputDirectory, { readArchitectures = lipoArchitectures } = {}) {
  const file = path.join(outputDirectory, FILE_NAME);
  if (!fs.existsSync(file)) throw new Error(`${FILE_NAME} is missing in the universal app.`);
  const architectures = readArchitectures(file);
  const missing = ['arm64', 'x86_64'].filter((name) => !architectures.includes(name));
  if (missing.length) throw new Error(`${FILE_NAME} in the universal app has ${architectures.join(' ') || 'no architecture'}, not ${missing.join(' ')}.`);
  console.log(`[cue] ${FILE_NAME}: ${architectures.join(' ')}`);
  return architectures;
}

module.exports = { buildMacShare, checkUniversalMacShare, clangArgs, FILE_NAME, SOURCE, SLICES };

if (require.main === module) {
  if (process.platform !== 'darwin') { console.log('cue_share.node is for macOS only; nothing to build here.'); process.exit(0); }
  const out = buildMacShare({ architectures: ['arm64', 'x64'], outputDirectory: path.join(__dirname, '..', 'native', 'mac-share', 'build') });
  console.log(`built ${out}`);
}
