// cue uses its own name and its own icon everywhere: the task list, the window title and class, the details of
// the program file, the icon. Until 0.2.29 the app and its scripts gave it the name and the icon of a program of
// another company. These tests fail when a name of another product comes back.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const pkg = JSON.parse(read('package.json'));
const config = require('../electron-builder.cjs');

/** Every text file that the app ships or that builds the app (not the tests: they name what is not allowed). */
function sources() {
  const out = ['main.js', 'preload.js', 'publik-updater.cjs', 'publik-update-verify.cjs', 'electron-builder.cjs', 'package.json'];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const p = path.posix.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(c?js|mjs|json|html|css|sh|py|ps1|mm?|h|yml|yaml|plist|gyp)$/.test(e.name)) out.push(p);
    }
  };
  for (const dir of ['src', 'renderer', 'scripts', 'native', 'vendor', 'build-resources', '.github']) walk(dir);
  return out;
}

// "Microsoft" is correct in a registry path, in the name of the meeting app and in a check for an open browser.
const ALLOWED = [/Software\\+Microsoft\\+Windows/gi, /Microsoft\\Windows\\/gi, /Microsoft Teams/g, /Microsoft Edge\.app/g];
// The official download addresses of the pinned dependencies, each exactly, and only in the script that stages them.
const STAGE = 'scripts/stage-eye-contact.js';
const DOWNLOADS = [
  /https:\/\/github\.com\/microsoft\/onnxruntime\/releases\/download\/v\$\{ortVersion\}\/\$\{name\}\.tgz`/g,
  /`\$\{nuget\}\/microsoft\.ml\.onnxruntime\.directml\/\$\{ortVersion\}\/microsoft\.ml\.onnxruntime\.directml\.\$\{ortVersion\}\.nupkg`/g,
  /`\$\{nuget\}\/microsoft\.ai\.directml\/1\.15\.4\/microsoft\.ai\.directml\.1\.15\.4\.nupkg`/g,
];
const OTHER_NAMES = /microsoft|edge ?update|msedge|runtime ?broker|searchhost|searchindexer|svchost|dllhost|conhost|taskhostw|ctfmon|csrss|audiodg|explorer\.exe|chrome\.exe|onedrive|WindowServer|mdworker|gnome-shell/i;

test('no file of the app or of its build has the name of another program', () => {
  const found = [];
  for (const file of sources()) {
    read(file).split('\n').forEach((line, i) => {
      const rest = [...ALLOWED, ...(file === STAGE ? DOWNLOADS : [])].reduce((text, re) => text.replace(re, ''), line);
      if (OTHER_NAMES.test(rest)) found.push(`${file}:${i + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(found, []);
  // `nuget` in those addresses is the official package host.
  assert.match(read(STAGE), /^const nuget = 'https:\/\/api\.nuget\.org\/v3-flatcontainer';$/m);
});

test('the name comes from package.json only: nothing sets another name while cue runs', () => {
  for (const file of sources().filter((f) => !/^(scripts|\.github)\//.test(f) && /\.c?js$/.test(f))) {
    assert.doesNotMatch(read(file), /\bapp\.(setName|setDesktopName)\s*\(|\bapp\.name\s*=[^=]|\bprocess\.title\s*=[^=]/, file);
  }
  assert.match(read('main.js'), /const WINDOW_TITLE = 'cue';/);
});

// The name decides the folder of the settings, the sign-in cookies and the meetings, and (Mac, Linux) the name of
// the keychain entry. Every release until now used "cue" for them: the other name was set later, after `ready`.
// The appId decides the Mac permissions, the Windows shortcut and the uninstall entry.
test('the names that hold the data of a person stay the same', () => {
  assert.equal(pkg.name, 'cue');
  assert.equal(pkg.productName, undefined);
  assert.equal(pkg.desktopName, undefined);
  assert.equal(pkg.author, 'cue', 'the company in the file details on Windows');
  assert.equal(config.appId, 'com.cue.overlay');
  assert.equal(config.productName, 'cue');
  for (const o of [config, config.win, config.mac, config.linux]) assert.equal(o.executableName, undefined);
  assert.equal(config.nsis.shortcutName, 'cue');
  for (const file of sources().filter((f) => /^(main\.js|src\/)/.test(f))) assert.doesNotMatch(read(file), /setPath\(\s*['"](userData|sessionData|appData)/, file);
});

// `npm start` on Windows: scripts/rename-electron.js makes cue.exe from electron.exe.
test('npm start on Windows: the program gets the name, the details and the icon of cue', async () => {
  const { patch, EXE } = require('../scripts/rename-electron.js');
  assert.equal(EXE, 'cue.exe');
  const { NtExecutable, NtExecutableResource, Resource, Data } = await import('resedit');
  const exe = NtExecutable.createEmpty(false, false);
  const res = NtExecutableResource.from(exe);
  const old = Resource.VersionInfo.createEmpty();
  old.lang = 1033;
  old.setStringValues({ lang: 1033, codepage: 1200 }, { CompanyName: 'GitHub, Inc.', ProductName: 'Electron', FileDescription: 'Electron', InternalName: 'electron.exe', LegalTrademarks: 'x' });
  old.outputToResourceEntries(res.entries);
  res.outputResource(exe);

  const after = NtExecutableResource.from(NtExecutable.from(await patch(Buffer.from(exe.generate()))));
  const [info] = Resource.VersionInfo.fromEntries(after.entries);
  assert.deepEqual({ ...info.getStringValues(info.getAllLanguagesForStringValues()[0]) }, {
    CompanyName: 'cue', ProductName: 'cue', FileDescription: 'cue', InternalName: 'cue', OriginalFilename: 'cue.exe',
    LegalCopyright: 'Copyright (c) cue', FileVersion: pkg.version, ProductVersion: pkg.version,
  });
  assert.equal(`${info.fixedInfo.fileVersionMS >>> 16}.${info.fixedInfo.fileVersionMS & 0xffff}.${info.fixedInfo.fileVersionLS >>> 16}`, pkg.version);
  const own = Data.IconFile.from(fs.readFileSync(path.join(ROOT, 'build-resources', 'icon.ico'))).icons.map((i) => i.data);
  const [group] = Resource.IconGroupEntry.fromEntries(after.entries);
  const images = group.getIconItemsFromEntries(after.entries);
  assert.equal(images.length, own.length);
  const bytes = (item) => Buffer.from(item.isIcon() ? item.generate() : item.bin).toString('hex');
  assert.deepEqual(images.map(bytes), own.map(bytes));
});
