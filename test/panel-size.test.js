// The panel had one fixed size, 624 px wide, 42 % of a 1470 px screen (report cdaadd65, GitHub issue #112). Now a drag
// at an edge or a lower corner changes it, and cue keeps the size. The code of main.js runs here in a vm with a
// stand-in screen, pointer and window; the look of a small and a large panel is checked in the real app.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { readSource, fnFrom } = require('./source-text');
const { panelWindowOptions } = require('../src/panel-keyboard');

const LAPTOP = { bounds: { x: 0, y: 0, width: 1470, height: 956 }, workArea: { x: 0, y: 33, width: 1470, height: 850 } };
const SMALL = { bounds: { x: 0, y: 0, width: 960, height: 540 }, workArea: { x: 0, y: 0, width: 960, height: 492 } }; // 1920 x 1080 at 200 %
const SECOND = { bounds: { x: 1470, y: 0, width: 2560, height: 1440 }, workArea: { x: 1470, y: 25, width: 2560, height: 1415 } };
const DEFAULTS = { windowX: null, windowY: null, windowScreen: '', panelW: null, panelH: null };

// main.js from the window's numbers to the end of createWindow, and its drag messages.
function start({ displays = [LAPTOP], settings = {}, drawn = 480, newMax = Infinity } = {}) {
  const main = readSource('main.js');
  const from = main.indexOf('// -------- window --------');
  const create = fnFrom(main, 'function createWindow() {');
  const drags = main.slice(main.indexOf('let windowDrag = null;'), main.indexOf('// Only the system settings panes.'));
  const saved = { ...DEFAULTS, ...settings };
  const on = {}; const screenOn = {}; const sent = [];
  const h = { displays, saved, sent, pointer: { x: 0, y: 0 }, ticks: new Map(), win: null, drawn, newMax, listening: false, stops: 0, asked: [], answer: 0 };
  const overlap = (a, b) => Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  class BrowserWindow {
    constructor(o) {
      this.b = { x: o.x, y: o.y, width: Math.min(o.width, h.newMax), height: o.height }; // Windows: a new window is no wider than the screen
      this.webContents = { on: (n, f) => { if (n === 'did-finish-load') this.loaded = f; }, once: () => {} };
      h.win = this;
    }
    getBounds() { return { ...this.b }; }
    setBounds(b) { this.b = { ...b }; }
    getPosition() { return [this.b.x, this.b.y]; }
    isDestroyed() { return false; }
  }
  for (const name of ['setContentProtection', 'setAlwaysOnTop', 'setVisibleOnAllWorkspaces', 'loadFile', 'setTitle', 'showInactive', 'on']) BrowserWindow.prototype[name] = () => {};
  let id = 0;
  const ctx = vm.createContext({
    win: null, store: { getSettings: () => saved, setSettings: (p) => Object.assign(saved, p) }, BrowserWindow, path, __dirname: '/cue', console, process: { env: {} },
    screen: {
      getPrimaryDisplay: () => h.displays[0],
      getDisplayMatching: (r) => h.displays.reduce((best, d) => (overlap(r, d.bounds) > overlap(r, best.bounds) ? d : best)),
      getCursorScreenPoint: () => ({ ...h.pointer }), on: (n, f) => { screenOn[n] = f; },
    },
    ipcMain: { on: (n, f) => { on[n] = f; }, handle: (n, f) => { on[n] = f; } },
    isListening: () => h.listening, switchCapturing: async (to) => { h.listening = to; h.stops++; }, screenTurn: null,
    showUpdateMessage: async (m) => { h.asked.push(m); return { response: h.answer }; }, send: (c, d) => sent.push([c, d]),
    panelWindowOptions, panelKeyboard: { take() {}, changed() {}, handBack() {} },
    isMac: true, isWindows: false, isLinux: false, WIN_IS_LOCAL_CONSOLE_SESSION: true, WIN_SUPPORTS_CONTENT_PROTECTION: true, WIN_BUILD: 0,
    CAPTURE_PROTECTED_ARG: 'x', captureProtectionOn: () => true, contextMenuFor: () => [], Menu: {}, resendUpdateMessages: () => {}, recordEvent: () => {}, restoredTurns: [], meetingMemory: null,
    setInterval: (f) => { h.ticks.set(++id, f); return id; }, clearInterval: (n) => h.ticks.delete(n),
    setTimeout: (f) => { h.later = f; return 1; }, clearTimeout: () => { h.later = null; },
    require: (p) => require(path.join('..', p)),
  });
  let panelSize = null;
  try { panelSize = require('../src/panel-size'); } catch { /* before the change */ }
  ctx.panelSize = panelSize;
  vm.runInContext(`${main.slice(from, main.indexOf(create))}\n${create}\n${drags}\ncreateWindow(); if (typeof watchScreens === 'function') watchScreens();`, ctx);
  h.win.loaded();
  h.emit = (name, ...a) => { assert.ok(on[name], `main.js does not answer ${name}`); return on[name]({}, ...a); };
  h.tick = () => [...h.ticks.values()].forEach((f) => f());
  h.screens = (list) => { h.displays = list; screenOn['display-metrics-changed'](); const f = h.later; h.later = null; if (f) f(); };
  // The panel on the screen, as styles.css draws it in this window.
  h.panel = () => {
    const last = sent.filter(([c]) => c === 'panel:size').pop();
    const own = last ? last[1].h : null;
    const width = h.win.b.width - 676;
    return { left: h.win.b.x + 338, right: h.win.b.x + 338 + width, top: h.win.b.y + 66, width, height: own === null ? h.drawn : own };
  };
  h.drag = (edge, dx, dy, steps = 4) => {
    h.pointer = { x: 700, y: 400 };
    h.emit('panel:resize-start', edge, h.panel().height);
    for (let i = 1; i <= steps; i++) { h.pointer = { x: 700 + Math.round((dx * i) / steps), y: 400 + Math.round((dy * i) / steps) }; h.tick(); }
    h.emit('panel:resize-end');
  };
  return h;
}
const inView = (p, { workArea: a }, height = p.height) => p.left >= a.x && p.right <= a.x + a.width && p.top >= a.y && p.top + height <= a.y + a.height;

test('nobody who leaves the edges alone sees a change: 624 px, in the middle, the window of before', () => {
  const h = start();
  assert.deepEqual(h.win.b, { x: 85, y: 39, width: 1300, height: 600 });
  assert.equal(h.panel().width, 624);
  const kept = start({ settings: { windowX: 500, windowY: 120 } }); // a file of 0.2.37
  assert.deepEqual(kept.win.b, { x: 200, y: 120, width: 1300, height: 600 });
  const pushedOut = start({ settings: { windowX: 1300, windowY: 120 } }); // half off the same screen, on purpose
  assert.equal(pushedOut.win.b.x, 1000);
});

test('the right edge, the left edge and the bottom follow the pointer; the opposite edge stays', () => {
  const h = start();
  const a = h.panel();
  h.drag('e', -150, 40);
  const b = h.panel();
  assert.deepEqual([b.left, b.right, b.height], [a.left, a.right - 150, a.height], 'right edge');
  assert.equal(h.saved.panelH, null, 'a side edge leaves the height to the answer');
  h.drag('w', -90, 0);
  const c = h.panel();
  assert.deepEqual([c.left, c.right], [b.left - 90, b.right], 'left edge');
  h.drag('s', 30, 120);
  const d = h.panel();
  assert.deepEqual([d.left, d.right, d.top, d.height], [c.left, c.right, c.top, c.height + 120], 'bottom');
  h.drag('sw', 60, -100);
  const e = h.panel();
  assert.deepEqual([e.left, e.right, e.height], [d.left + 60, d.right, d.height - 100], 'lower left corner');
  h.drag('se', 25, 35);
  const f = h.panel();
  assert.deepEqual([f.left, f.right, f.height], [e.left, e.right + 25, e.height + 35], 'lower right corner');
});

test('never smaller than 360 x 360, never past the screen', () => {
  const h = start();
  h.drag('se', -2000, -2000);
  assert.deepEqual([h.panel().width, h.panel().height], [360, 360]);
  h.drag('se', 5000, 5000);
  assert.ok(inView(h.panel(), LAPTOP), JSON.stringify(h.panel()));
  h.drag('w', -5000, 0);
  assert.ok(inView(h.panel(), LAPTOP), JSON.stringify(h.panel()));
  assert.ok(h.panel().width > 1440 && h.panel().height > 750, 'as large as the screen');
});

test('a panel that stands half outside keeps an edge in view: no drag can push the rest of it out', () => {
  const area = LAPTOP.workArea;
  const seen = (p) => Math.min(p.right, area.x + area.width) - Math.max(p.left, area.x);
  const left = start({ settings: { windowX: -500, windowY: 120 } });
  left.drag('e', -left.panel().right, 0); // its right edge to the left edge of the screen
  assert.equal(seen(left.panel()), 100);
  const right = start({ settings: { windowX: 1300, windowY: 120 } });
  right.drag('w', area.width - right.panel().left, 0);
  assert.equal(seen(right.panel()), 100);
  // Only 62 px were in view: a small drag does not make the panel jump.
  const far = start({ settings: { windowX: -600, windowY: 120 } });
  const before = far.panel();
  far.drag('e', -5, 0);
  assert.deepEqual(far.panel(), before);
});

test('cue remembers the size and the place for the next start', () => {
  const h = start();
  h.drag('se', -200, -60);
  const a = h.panel();
  const next = start({ settings: h.saved });
  assert.deepEqual(next.panel(), a);
  assert.equal(next.panel().width, 424);
});

test('a smaller screen: the whole panel is in view, and the size comes back on the large one', () => {
  const h = start({ displays: [LAPTOP] });
  h.drag('se', 300, 150);
  const large = h.panel();
  const low = start({ displays: [SMALL], settings: { ...h.saved } });
  assert.ok(inView(low.panel(), SMALL), JSON.stringify(low.panel()));
  assert.equal(start({ displays: [LAPTOP], settings: low.saved }).panel().width, large.width);
  // The normal size on such a screen: the window ends at the screen too (the answer gives way).
  const normal = start({ displays: [SMALL] });
  assert.equal(normal.win.b.height, 492);
  assert.equal(start({ displays: [SMALL], newMax: 960 }).panel().width, 624, 'Windows');
  // While cue runs: the scale or the resolution changes.
  h.screens([SMALL]);
  assert.ok(inView(h.panel(), SMALL), JSON.stringify(h.panel()));
  h.screens([LAPTOP]);
  assert.deepEqual([h.panel().width, h.panel().height], [large.width, large.height]);
});

test('another display: cue opens where it was, and comes back whole when that display is gone', () => {
  const far = { windowX: 2600, windowY: 200, windowScreen: '1470,0,2560,1440', panelW: 1200, panelH: 900 };
  const there = start({ displays: [LAPTOP, SECOND], settings: far });
  assert.deepEqual([there.panel().left, there.panel().width, there.panel().height], [2638, 1200, 900]);
  const gone = start({ displays: [LAPTOP], settings: far });
  assert.ok(inView(gone.panel(), LAPTOP), JSON.stringify(gone.panel()));
  const old = start({ displays: [LAPTOP], settings: { windowX: 2600, windowY: 200 } }); // a file of 0.2.37: 62 px were in view
  assert.ok(inView(old.panel(), LAPTOP), JSON.stringify(old.panel()));
  // The Dock that comes and goes does not move a panel that is half out of view on purpose.
  const out = start({ settings: { windowX: 1300, windowY: 120, windowScreen: '0,0,1470,956' } });
  out.screens([{ bounds: LAPTOP.bounds, workArea: { ...LAPTOP.workArea, height: 923 } }]);
  assert.equal(out.win.b.x, 1000);
});

test('a double press gives the normal size back, with no size in between', () => {
  const h = start();
  h.drag('se', -200, -60);
  const before = { ...h.saved };
  h.emit('panel:resize-start', 'e', h.panel().height); h.tick(); h.emit('panel:resize-end'); // a press that does not move
  assert.deepEqual([h.saved.panelW, h.saved.panelH], [before.panelW, before.panelH]);
  h.emit('panel:size-normal');
  assert.deepEqual([h.saved.panelW, h.saved.panelH, h.panel().width], [null, null, 624]);
  assert.deepEqual({ ...h.sent.pop()[1] }, { h: null, normal: true, mode: 'meeting' });
  assert.ok(inView(h.panel(), LAPTOP, 526));
});

// Report faf240dd: a mode for the screen only, in a smaller panel with a size of its own.
test('screen mode: a smaller panel under the same switch, and each mode keeps its own size', async () => {
  const h = start();
  const before = h.panel();
  assert.equal(await h.emit('mode:set', 'screen'), 'screen');
  assert.equal(h.panel().width, 440);
  assert.equal(h.panel().right, before.right, 'the switch stands at the right edge and stays under the pointer');
  assert.equal(h.sent.filter(([c]) => c === 'panel:size').pop()[1].mode, 'screen');
  h.drag('se', -40, 60);
  const small = h.panel();
  assert.deepEqual([h.saved.screenPanelW, h.saved.screenPanelH, h.saved.panelW, h.saved.panelH], [400, 540, null, null]);
  await h.emit('mode:set', 'meeting');
  assert.equal(h.panel().width, 624);
  await h.emit('mode:set', 'screen');
  assert.deepEqual([h.panel().width, h.panel().height], [small.width, small.height]);
  // The next start: the last mode, its size, and the same place.
  const next = start({ settings: { ...h.saved } });
  assert.deepEqual(next.panel(), h.panel());
  // The way back to the normal size is for this mode alone.
  next.saved.panelW = 700;
  next.emit('panel:size-normal');
  assert.equal(next.panel().width, 440);
  assert.equal(next.saved.panelW, 700);
});

test('screen mode: there and back leaves a panel that nobody dragged where it was; nothing else is a mode', async () => {
  const h = start();
  const before = h.win.b;
  await h.emit('mode:set', 'screen');
  await h.emit('mode:set', 'meeting');
  assert.deepEqual(h.win.b, before);
  assert.equal(await h.emit('mode:set', 'exam'), 'meeting');
  assert.equal(h.saved.panelMode, 'meeting');
});

test('screen mode: a running session ends only when the person says so', async () => {
  const h = start();
  h.listening = true; h.answer = 1; // Keep the session
  assert.equal(await h.emit('mode:set', 'screen'), 'meeting');
  assert.deepEqual([h.listening, h.stops, h.panel().width], [true, 0, 624]);
  assert.deepEqual(JSON.parse(JSON.stringify(h.asked[0].buttons)), ['End session', 'Keep the session']);
  h.answer = 0;
  assert.equal(await h.emit('mode:set', 'screen'), 'screen');
  assert.deepEqual([h.listening, h.stops, h.panel().width], [false, 1, 440]);
  await h.emit('mode:set', 'meeting');
  assert.equal(h.asked.length, 2, 'no question on the way back, and cue does not listen by itself');
  assert.equal(h.listening, false);
});

test('the page: five edges in the panel, a line on them, and the plain arrow while cue is hidden from shares', () => {
  const html = readSource('renderer/index.html');
  const css = readSource('renderer/styles.css');
  const renderer = readSource('renderer/renderer.js');
  const wrap = html.slice(html.indexOf('<div id="panel-wrap">'), html.indexOf('id="transcript-sidebar"'));
  assert.deepEqual([...wrap.matchAll(/class="grip [^"]+" data-edge="(\w+)"/g)].map((m) => m[1]).sort(), ['e', 's', 'se', 'sw', 'w']);
  assert.match(css, /\.grip:hover::after, \.grip\.on::after \{ opacity: 1; \}/);
  assert.match(css, /html\.capture-protected \*[^{]*\{\s*cursor: default !important;/);
  assert.match(renderer, /grip\.addEventListener\('dblclick', \(\) => cue\.panelNormalSize\(\)\)/);
  assert.match(renderer, /\$\('#s-normal-size'\)\.addEventListener\('click', \(\) => cue\.panelNormalSize\(\)\)/);
  // The numbers that styles.css and src/panel-size.js share.
  const size = require('../src/panel-size');
  assert.match(css, new RegExp(`--side-w: ${size.SIDE_W}px;`));
  assert.match(css, new RegExp(`width: calc\\(var\\(--main-w\\) - ${2 * size.COLUMN_PAD}px\\);`));
});
