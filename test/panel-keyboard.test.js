// Report 92141876: a press on a button of cue made cue the active app, and the letters typed after it did not
// reach Chrome. The real run on macOS and Windows is in the pull request; this keeps the wiring in place.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readSource, fnFrom } = require('./source-text');
const main = readSource('main.js');
const renderer = readSource('renderer/renderer.js');

test('the window of cue leaves the focus where it is: macOS and Windows, not Linux', () => {
  assert.match(fnFrom(main, 'function createWindow() {'), /\.\.\.panelWindowOptions\(process\.platform\),/);
  const { panelWindowOptions } = require('../src/panel-keyboard');
  assert.deepEqual(panelWindowOptions('darwin'), { type: 'panel', focusable: false });
  assert.deepEqual(panelWindowOptions('win32'), { focusable: false }); // the type stays 'toolbar' (createWindow)
  assert.deepEqual(panelWindowOptions('linux'), {});
});

// A window that keeps the order of the calls. `focused`: this window has the keyboard.
function fakeWindow() {
  const w = {
    calls: [], focusable: false, focused: false, onTop: true,
    isDestroyed: () => false, isFocused: () => w.focused, isFocusable: () => w.focusable, isAlwaysOnTop: () => w.onTop,
    setFocusable: (v) => { w.focusable = v; w.calls.push(`focusable ${v}`); },
    setAlwaysOnTop: (v) => { w.onTop = v; w.calls.push(`on top ${v}`); },
    setSkipTaskbar: (v) => w.calls.push(`skip taskbar ${v}`),
    focus: () => { w.focused = true; w.calls.push('focus'); },
  };
  return w;
}
function keyboardFor(platform, w, more = {}) {
  const { createPanelKeyboard } = require('../src/panel-keyboard');
  return createPanelKeyboard({ platform, getWindow: () => w, cueHasFocus: () => w.focused, later: (fn) => fn(), ...more });
}

test('a text box takes the keyboard, and the next press into another app gives it back', () => {
  for (const platform of ['darwin', 'win32']) {
    const w = fakeWindow(), k = keyboardFor(platform, w);
    k.take();
    assert.equal(w.focusable, true);
    assert.equal(w.calls.at(-1), 'focus');
    k.settle(); // the pointer moves over the panel while the person types in it
    assert.equal(w.focusable, true);
    w.focused = false;
    k.blurred();
    // Windows: not yet. With the Start menu open, Electron's setFocusable made Chrome flash in the taskbar.
    assert.equal(w.focusable, platform === 'win32');
    k.settle(); // the pointer is on the panel again
    assert.equal(w.focusable, false, `${platform}: a press on a button must take nothing again`);
    assert.equal(w.onTop, true);
  }
});

test('macOS: cue is the active app while it has the keyboard, and its panel forgets the keyboard after it', () => {
  const w = fakeWindow();
  const macShare = () => ({ keepOtherAppActive: () => w.calls.push('keep'), forgetKeyboard: () => w.calls.push('forget'), voiceOverOn: () => 0 });
  const k = keyboardFor('darwin', w, { macShare, activateApp: () => w.calls.push('active') });
  k.settle(); // the pointer is on the panel: nothing to forget
  k.take();
  w.focused = false;
  k.blurred();
  k.settle();
  assert.deepEqual(w.calls, ['keep', 'focusable true', 'active', 'focus', 'keep', 'focusable false', 'forget', 'keep']);
});

test('Windows: setFocusable activates the window below cue, so cue is not above the other on-top windows then', () => {
  const w = fakeWindow();
  keyboardFor('win32', w).take();
  assert.deepEqual(w.calls, ['on top false', 'focusable true', 'skip taskbar true', 'on top true', 'focus']);
});

test('a file box keeps the keyboard until it closes, and Linux is not changed', async () => {
  const w = fakeWindow(), k = keyboardFor('win32', w);
  const answer = await k.duringDialog(async () => { w.focused = false; k.settle(); assert.equal(w.focusable, true); return 'file'; });
  assert.equal(answer, 'file');
  assert.equal(w.focusable, false);
  const l = fakeWindow(), linux = keyboardFor('linux', l);
  linux.take(); linux.blurred(); linux.settle(); linux.changed(); linux.handBack();
  assert.deepEqual(l.calls, []);
});

test('VoiceOver can move the keyboard into the panel, and macOS gets the front back after the first open', () => {
  const w = fakeWindow();
  let hidden = 0;
  const native = [];
  const macShare = () => ({ keepOtherAppActive: () => native.push('keep'), unhideQuietly: () => native.push('unhide'), voiceOverOn: () => 1 });
  const k = keyboardFor('darwin', w, { hideApp: () => { hidden += 1; }, macShare });
  k.changed();
  assert.equal(w.focusable, true);
  k.handBack();
  assert.equal(hidden, 1);
  w.focused = true;
  k.handBack();
  assert.equal(hidden, 1, 'not while the person types in cue');
  assert.deepEqual(native, ['keep', 'unhide']);
  // Electron's window type "panel" alone: a press still made cue the active app (macOS 15).
  const source = readSource('native/mac-share/cue_share.m');
  for (const name of ['keepOtherAppActive', 'forgetKeyboard', 'unhideQuietly', 'voiceOverOn']) assert.ok(source.includes(`napi_create_function(env, "${name}"`), name);
});

test('the page says at each press if it is into a text box, and when the pointer is on the panel again', () => {
  assert.match(main, /if \(!v\) panelKeyboard\.settle\(\);[^\n]*\n\s+mouseIgnored = /);
  assert.match(renderer, /window\.addEventListener\('blur', \(\) => \{ lostKeyboard = true; \}\);/);
  assert.match(renderer, /const TEXT_BOX = '#input-area, textarea, input:not\(\[type="range"\]\):not\(\[type="checkbox"\]\)';/);
  assert.match(renderer, /addEventListener\('mousedown', \(e\) => \{ selecting = false; cue\.panelPressed\(!!e\.target\.closest\(TEXT_BOX\)\); \}, true\)/);
  assert.match(main, /ipcMain\.on\('panel:press', [\s\S]{0,300}if \(wantsKeyboard\) panelKeyboard\.take\(\);/);
  // Copy and Paste of the right-click menu act on the window that has the keyboard.
  assert.match(fnFrom(main, 'function createWindow() {'), /panelKeyboard\.take\(\);[^\n]*\n\s+Menu\.buildFromTemplate\(items\)\.popup/);
});

test('a button that opens a key field gives it the keyboard: a key pasted at once must not go to the app below', () => {
  const vm = require('node:vm');
  const run = (name) => {
    const calls = [];
    const field = (id) => ({ focus: () => calls.push(`focus ${id}`), select() {}, click() {}, open: false });
    const typeIn = renderer.match(/ {2}function typeIn\([^\n]*\n/);
    vm.runInNewContext(`${typeIn ? typeIn[0] : ''}${fnFrom(renderer, `  function ${name}() {`)}; ${name}()`, {
      cue: { panelPressed: (v) => calls.push(`keyboard ${v}`) }, $: (q) => field(q.slice(1)), openSettings() {}, settings: { provider: 'groq' },
      document: { getElementById: field, querySelector: field },
    });
    return calls;
  };
  assert.deepEqual(run('fixOwnKey'), ['keyboard true', 'focus key-groq']);
  assert.deepEqual(run('selectByoProvider'), ['keyboard true', 'focus key-openai']);
});
