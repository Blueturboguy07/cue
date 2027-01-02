// Small faults of 0.2.38 (check of Jan 2 2027; the real run on macOS and Windows is in the pull request):
// - a screen share showed the plan page, also while cue keeps itself out of captures;
// - macOS: a second start of cue took the front, and the typed letters were lost;
// - a white scrollbar on the dark panel.
const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { readSource, fnFrom } = require('./source-text');

class BrowserWindow extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.webContents = Object.assign(new EventEmitter(), {
      css: '', setWindowOpenHandler: (open) => { this.open = open; }, insertCSS: async (css) => { this.webContents.css += css; },
    });
    BrowserWindow.last = this;
  }
  setMenuBarVisibility() {}
  setHiddenInMissionControl() {}
  setContentProtection(on) { this.protected = on; }
  isDestroyed() { return false; }
  show() { this.protected = false; this.emit('show'); } // Windows: a hidden window loses its protection when it is shown
  async loadURL() {}
}
const electron = {
  app: { getName: () => 'cue' }, ipcMain: new EventEmitter(), shell: {}, BrowserWindow,
  screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) },
};
const load = Module._load;
Module._load = (name, ...more) => (name === 'electron' ? electron : load(name, ...more));
const { openSignInView } = require('../src/publik-gate');
Module._load = load;

test('the plan page and its sign-in popup stay out of screen shares while cue does', () => {
  for (const hidden of [true, false]) {
    const { view } = openSignInView('https://publikhq.com/embed/plan', { modal: false, hidden });
    view.emit('ready-to-show');
    assert.equal(!!view.protected, hidden, 'also after the window is shown');
    assert.equal(!!view.options.skipTaskbar, hidden);
    view.webContents.emit('dom-ready');
    assert.equal(/cursor: default !important/.test(view.webContents.css), hidden, 'a capture shows the pointer: the plain arrow');
    const popup = new BrowserWindow(view.open({ url: 'https://publikhq.com/signin-popup' }).overrideBrowserWindowOptions);
    view.webContents.emit('did-create-window', popup);
    assert.equal(!!popup.protected, hidden);
    assert.equal(!!popup.options.skipTaskbar, hidden);
  }
  const calls = readSource('main.js').match(/openSignInView\(inside, .*\);/g);
  assert.equal(calls.length, 2);
  for (const call of calls) assert.match(call, /hidden: captureProtectionOn\(\)/);
});

test('macOS: a second start of cue gives the front back to the app the person is in', () => {
  const { createPanelKeyboard } = require('../src/panel-keyboard');
  const run = (platform, cueHasFocus) => {
    const calls = [];
    createPanelKeyboard({ platform, getWindow: () => null, cueHasFocus: () => cueHasFocus, hideApp: () => calls.push('hide'), macShare: () => ({ unhideQuietly: () => calls.push('unhide') }), later: (fn) => fn() }).startedAgain();
    return calls;
  };
  assert.deepEqual(run('darwin', false), ['hide', 'unhide']);
  assert.deepEqual(run('darwin', true), [], 'an open window of cue got the keyboard: it keeps it');
  assert.deepEqual(run('win32', false), []);
  // A file box of the system is no window of cue, so cueHasFocus is false. app.hide would take it off the screen.
  const calls = [];
  const keyboard = createPanelKeyboard({ platform: 'darwin', getWindow: () => null, cueHasFocus: () => false, hideApp: () => calls.push('hide'), later: (fn) => fn() });
  keyboard.duringDialog(() => { keyboard.startedAgain(); return new Promise(() => {}); });
  assert.deepEqual(calls, [], 'an open file box stays');
  // In launchApp: a person who came through the permission window has it too.
  assert.match(fnFrom(readSource('main.js'), 'function launchApp() {'), /app\.on\('activate', panelKeyboard\.startedAgain\);/);
});

test('no white scrollbar on the dark panel', () => {
  assert.match(readSource('renderer/styles.css'), /:root \{ scrollbar-color: rgba\(255,255,255,0\.\d+\) transparent; \}/);
});
