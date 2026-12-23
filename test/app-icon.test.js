const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

// cue's own app icon (scripts/make-app-icon.py). Until 0.2.23 no icon file existed, so every build showed
// Electron's default atom icon. These tests fail if a file goes missing or the config stops naming it.
const ROOT = path.join(__dirname, '..');
const config = require('../electron-builder.cjs');

function pngSize(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'a PNG file');
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

test('the mac, win and linux configs name icon files that exist', () => {
  assert.equal(config.mac.icon, 'build-resources/icon.icns');
  assert.equal(config.win.icon, 'build-resources/icon.ico');
  assert.equal(config.linux.icon, 'build-resources/icons');
  for (const p of [config.mac.icon, config.win.icon, config.linux.icon]) {
    assert.ok(fs.existsSync(path.join(ROOT, p)), `${p} exists`);
  }
});

test('icon.icns is an Apple icon file with the 1024 px image', () => {
  const buf = fs.readFileSync(path.join(ROOT, config.mac.icon));
  assert.equal(buf.subarray(0, 4).toString('latin1'), 'icns');
  assert.equal(buf.readUInt32BE(4), buf.length, 'the length in the header is the file length');
  const types = [];
  for (let off = 8; off < buf.length;) { types.push(buf.subarray(off, off + 4).toString('latin1')); off += buf.readUInt32BE(off + 4); }
  assert.ok(types.includes('ic10'), `the 1024 px entry (ic10) is there: ${types.join(' ')}`);
});

test('icon.ico holds 16 to 256 px images (electron-builder refuses an .ico with no 256 px image)', () => {
  const buf = fs.readFileSync(path.join(ROOT, config.win.icon));
  assert.deepEqual([buf.readUInt16LE(0), buf.readUInt16LE(2)], [0, 1], 'an .ico header');
  const sizes = [];
  for (let i = 0; i < buf.readUInt16LE(4); i++) sizes.push(buf.readUInt8(6 + i * 16) || 256);
  assert.deepEqual(sizes.sort((a, b) => a - b), [16, 24, 32, 48, 64, 128, 256]);
});

test('the Linux folder holds one square PNG of the named size for each size', () => {
  const dir = path.join(ROOT, config.linux.icon);
  const names = fs.readdirSync(dir).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  assert.deepEqual(names, [16, 24, 32, 48, 64, 128, 256, 512].map((s) => `${s}x${s}.png`));
  for (const name of names) {
    const s = parseInt(name, 10);
    assert.deepEqual(pngSize(fs.readFileSync(path.join(dir, name))), [s, s], name);
  }
});

test('the icon files stay out of the app folder: only build-resources holds them', () => {
  assert.equal(config.directories.buildResources, 'build-resources');
  assert.ok(!config.files.some((f) => f.startsWith('build-resources')), 'the files allowlist does not pack build-resources');
});

// Linux window icon (0.2.24 check, Dec 13 2026): Electron sets no icon on a Linux window, and cue's window class
// matches no .desktop file, so the panel showed a generic icon for "Sign in with publik".
const windowIcon = require('../src/window-icon');

test('the Linux build copies the 128 px icon into the resources as cue-icon.png', () => {
  assert.deepEqual(config.linux.extraResources, [{ from: 'build-resources/icons/128x128.png', to: windowIcon.FILE }]);
  assert.ok(fs.existsSync(path.join(ROOT, config.linux.extraResources[0].from)));
});

test('linuxWindowIconPath: the packed file first, then the source file, else none', () => {
  const have = (set) => (p) => set.has(p);
  const packed = path.join('/opt/cue/resources', 'cue-icon.png');
  const source = path.join('/src/cue', 'build-resources', 'icons', '128x128.png');
  assert.equal(windowIcon.linuxWindowIconPath({ resourcesPath: '/opt/cue/resources', appDir: '/src/cue', exists: have(new Set([packed, source])) }), packed);
  assert.equal(windowIcon.linuxWindowIconPath({ resourcesPath: '/opt/cue/resources', appDir: '/src/cue', exists: have(new Set([source])) }), source);
  assert.equal(windowIcon.linuxWindowIconPath({ resourcesPath: '/opt/cue/resources', appDir: '/src/cue', exists: have(new Set()) }), null);
  assert.equal(windowIcon.linuxWindowIconPath({ resourcesPath: '/x', exists: () => { throw new Error('no access'); } }), null);
});

test('useLinuxWindowIcon gives each new window the icon on Linux only', () => {
  const handlers = [];
  const app = { on: (name, fn) => handlers.push([name, fn]) };
  assert.equal(windowIcon.useLinuxWindowIcon({ app, platform: 'darwin', iconPath: '/i.png' }), false);
  assert.equal(windowIcon.useLinuxWindowIcon({ app, platform: 'win32', iconPath: '/i.png' }), false);
  assert.equal(windowIcon.useLinuxWindowIcon({ app, platform: 'linux', iconPath: null }), false);
  assert.equal(handlers.length, 0);
  assert.equal(windowIcon.useLinuxWindowIcon({ app, platform: 'linux', iconPath: '/i.png' }), true);
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0][0], 'browser-window-created');
  const set = [];
  handlers[0][1]({}, { setIcon: (p) => set.push(p) });
  handlers[0][1]({}, { setIcon: () => { throw new Error('destroyed'); } });
  assert.deepEqual(set, ['/i.png']);
});

test('main.js turns the Linux window icon on before any window', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const at = main.indexOf('windowIcon.useLinuxWindowIcon(');
  assert.ok(at > 0, 'main.js calls useLinuxWindowIcon');
  assert.ok(at < main.indexOf('new BrowserWindow('), 'before the first window');
  assert.ok(at < main.indexOf('app.whenReady()'), 'before app.whenReady');
});
