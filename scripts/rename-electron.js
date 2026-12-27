// postinstall, Windows only: `npm start` runs cue.exe, not electron.exe, so Task Manager shows cue with its own
// name and icon (build-resources/icon.ico). A packed cue.exe gets the same from electron-builder.cjs.
// Uses resedit (pure Node.js) — no external exe, works without admin rights. Idempotent.

const fs   = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const EXE  = 'cue.exe';

/** electron.exe (or an older copy of it) in, cue.exe out. */
async function patch(buffer) {
  const { NtExecutable, NtExecutableResource, Resource, Data } = await import('resedit');
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const [major, minor, micro] = version.split('.').map((n) => parseInt(n, 10) || 0);
  const exe = NtExecutable.from(buffer);
  const res = NtExecutableResource.from(exe);

  const [info] = Resource.VersionInfo.fromEntries(res.entries);
  if (info) {
    for (const lang of info.getAllLanguagesForStringValues()) {
      info.removeAllStringValues(lang); // nothing of the old details stays
      info.setStringValues(lang, {
        FileDescription:  'cue',
        ProductName:      'cue',
        CompanyName:      'cue',
        LegalCopyright:   'Copyright (c) cue',
        OriginalFilename: EXE,
        InternalName:     'cue',
      });
      info.setFileVersion(major, minor, micro, 0, lang.lang);
      info.setProductVersion(major, minor, micro, 0, lang.lang);
      info.setStringValues(lang, { FileVersion: version, ProductVersion: version });
    }
    info.outputToResourceEntries(res.entries);
  }

  const icons = Data.IconFile.from(fs.readFileSync(path.join(ROOT, 'build-resources', 'icon.ico'))).icons.map((i) => i.data);
  Resource.IconGroupEntry.replaceIconsForResource(res.entries, 1, 1033, icons); // Electron's icon group: 1, English

  res.outputResource(exe);
  return Buffer.from(exe.generate());
}

async function main() {
  const electron = path.join(ROOT, 'node_modules', 'electron');
  const distDir = path.join(electron, 'dist');
  const pathTxt = path.join(electron, 'path.txt');
  const target  = path.join(distDir, EXE);

  // The program that Electron's own install made, else the one that path.txt names (an older checkout of cue
  // gave it another name).
  let named = '';
  try { named = path.basename(fs.readFileSync(pathTxt, 'utf8').trim()); } catch { /* Electron is not installed */ }
  const src = ['electron.exe', named].find((name) => name && fs.existsSync(path.join(distDir, name)));
  if (!src) {
    console.warn('[postinstall] No electron exe found — skipping.');
    return;
  }
  if (src !== EXE) {
    // Copy, then remove: a copy is not locked even if the original is.
    fs.copyFileSync(path.join(distDir, src), target);
    for (const name of new Set([src, named])) {
      if (!name || name === EXE) continue;
      try { fs.rmSync(path.join(distDir, name), { force: true }); } catch { /* Defender may hold it — not fatal */ }
    }
  }
  fs.writeFileSync(pathTxt, EXE);

  let lastErr;
  for (let attempt = 1; attempt <= 5; attempt++) { // retry: Defender may scan the new file briefly
    try {
      fs.writeFileSync(target, await patch(fs.readFileSync(target)));
      console.log(`[postinstall] ${EXE}: cue's name and icon are set.`);
      return;
    } catch (e) {
      lastErr = e;
      if (attempt < 5) await new Promise((r) => setTimeout(r, 1500));
    }
  }
  console.warn(`[postinstall] Could not patch exe after 5 attempts: ${lastErr.message}`);
}

if (require.main === module && process.platform === 'win32') main();

module.exports = { patch, EXE };
