// Blind test round r2, Linux problems 12, 13, 33, 46, 47 (all 4 Linux sessions). Repro on a clean Ubuntu 24.04
// machine with 0.2.21: the welcome said "stays hidden from screen shares", step 2 asked for two macOS
// permissions with dead buttons, every shortcut showed ⌘, the taskbar showed the name of another program, and a grey
// box covered part of the screen during the guide. The fixed screens were checked there by hand (fix notes).
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { readSource } = require('./source-text');

const main = readSource('main.js');
const renderer = readSource('renderer/renderer.js');
const css = readSource('renderer/styles.css');

test('Linux: shortcuts show Ctrl, never ⌘', () => {
  assert.match(renderer, /const ctrlKeys = !isMac;/);
  for (const name of ['assistShortcut', 'sayShortcut', 'quitShortcut']) {
    assert.match(renderer, new RegExp(`const ${name} = ctrlKeys \\?`));
  }
  assert.match(renderer, /sayHintEl\.textContent = ctrlKeys \?/);
  assert.equal((renderer.match(/= isWindows \? '<span class="kbd">/g) || []).length, 0);
});

test('Linux: no macOS permission step, and the welcome does not promise hiding from screen shares', () => {
  assert.match(renderer, /if \(isLinux\) OB_STEPS\.splice\(OB_STEPS\.findIndex\(\(st\) => st\.permissions\), 1\);/);
  const welcome = renderer.slice(renderer.indexOf('  const WELCOME_SUB = isLinux'), renderer.indexOf(";\n", renderer.indexOf('  const WELCOME_SUB = isLinux')) + 2);
  const linux = vm.runInNewContext(`${welcome.replace('const WELCOME_SUB', 'var WELCOME_SUB')} WELCOME_SUB`, { isLinux: true });
  const mac = vm.runInNewContext(`${welcome.replace('const WELCOME_SUB', 'var WELCOME_SUB')} WELCOME_SUB`, { isLinux: false });
  assert.ok(!/hidden/.test(linux), linux);
  assert.match(linux, /On Linux, screen shares show cue\./);
  assert.match(mac, /stays hidden from screen shares/);
});

test('Windows: the permission step asks only for the microphone', () => {
  const block = renderer.slice(renderer.indexOf('    if (isWindows) {\n      const ob = OB_STEPS.find'), renderer.indexOf('    if (isLinux) OB_STEPS.splice'));
  assert.ok(block.includes("ob.buttons.filter((b) => !b.label.toLowerCase().includes('screen'))"));
  assert.ok(!block.includes('winBuild'), 'every Windows build, not only Windows 10');
});

test('Linux: the window title is "cue"; the sheets have a clear backdrop; keyboard focus shows', () => {
  assert.match(main, /const WINDOW_TITLE = 'cue';/);
  assert.equal((main.match(/win\.setTitle\(WINDOW_TITLE\)/g) || []).length, 2);
  assert.match(css, /\.platform-linux #onboard-scrim[^{]*\{\s*background: transparent;/);
  assert.match(css, /button:focus-visible \{ outline: 2px solid/);
  assert.match(renderer, /document\.documentElement\.classList\.add\(`platform-\$\{cue\.platform\}`\);/);
});

test('Windows: opening a Settings pane lets Settings come in front of cue until cue is clicked (r2 #19)', () => {
  const fn = main.slice(main.indexOf("ipcMain.on('open-pane'"), main.indexOf('\n});\n', main.indexOf("ipcMain.on('open-pane'")));
  assert.ok(fn.includes("!/^(ms-settings:|x-apple\\.systempreferences:)/.test(url)) return;"), fn);
  assert.ok(fn.includes("win.setAlwaysOnTop(false);"));
  // A press on cue gives it no focus any more (src/panel-keyboard.js): the press itself brings it on top again.
  assert.ok(fn.includes('steppedBack = true;'));
  assert.ok(main.includes("if (steppedBack) { steppedBack = false; win.setAlwaysOnTop(true, 'screen-saver', 1); }"));
});
