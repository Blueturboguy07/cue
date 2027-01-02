// 0.2.24 checks (macOS and Windows): with cue hidden from screen shares, a hover on the hidden top bar still put
// "Quit cue (⌘⇧X)" / "Start session" in the capture. A native tooltip is a window of its own (Windows: a
// Chrome_WidgetWin_1 tooltip window with display affinity 0). While protected, the page has no `title` at all
// and draws the hint itself (renderer/tips.js); with protection off, the page keeps its titles.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { readSource, fnFrom } = require('./source-text');

const tipsFile = path.join(__dirname, '..', 'renderer', 'tips.js');
const tips = () => {
  assert.ok(fs.existsSync(tipsFile), 'renderer/tips.js is missing');
  return require(tipsFile);
};

// A small stand-in for the DOM: elements with attributes, children and text.
class El {
  constructor(tag, attrs = {}, text = '') {
    this.nodeType = 1;
    this.tagName = tag;
    this.attrs = new Map(Object.entries(attrs));
    this.kids = [];
    this.text = text;
    this.parent = null;
    this.style = {};
    this.hidden = false;
    this.rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  get isConnected() { return true; }
  hasAttribute(n) { return this.attrs.has(n); }
  getAttribute(n) { return this.attrs.has(n) ? this.attrs.get(n) : null; }
  setAttribute(n, v) { this.attrs.set(n, String(v)); }
  removeAttribute(n) { this.attrs.delete(n); }
  get textContent() { return this.text + this.kids.map((k) => k.textContent).join(''); }
  set textContent(v) { this.text = String(v); this.kids = []; }
  appendChild(k) { k.parent = this; this.kids.push(k); return k; }
  all() { return this.kids.flatMap((k) => [k, ...k.all()]); }
  querySelectorAll(sel) { assert.equal(sel, '[title]'); return this.all().filter((e) => e.hasAttribute('title')); }
  closest(sel) {
    const name = sel.match(/^\[(.+)\]$/)[1];
    for (let e = this; e; e = e.parent) if (e.hasAttribute(name)) return e;
    return null;
  }
  contains(o) { for (let e = o; e; e = e.parent) if (e === this) return true; return false; }
  getBoundingClientRect() { return this.rect; }
  get offsetWidth() { return 120; }
  get offsetHeight() { return 22; }
}

function page() {
  const html = new El('html');
  const body = html.appendChild(new El('body'));
  const listeners = {};
  const observers = [];
  class Observer {
    constructor(cb) { this.cb = cb; observers.push(this); }
    observe(node, opts) { this.node = node; this.opts = opts; }
  }
  const document = {
    documentElement: html, body,
    createElement: (tag) => new El(tag),
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  const window = { innerWidth: 1280, innerHeight: 600, addEventListener: () => {} };
  return { html, body, document, window, Observer, observers, listeners };
}

// The controls of index.html that carry a title, as the page has them.
function controlsOfIndexHtml(body) {
  const html = readSource('renderer/index.html');
  const out = [];
  for (const m of html.matchAll(/<(\w+)\b([^>]*?)\btitle="([^"]*)"([^>]*)>/g)) {
    const attrs = { title: m[3] };
    const label = (m[2] + m[4]).match(/aria-label="([^"]*)"/);
    if (label) attrs['aria-label'] = label[1];
    const id = (m[2] + m[4]).match(/\bid="([^"]*)"/);
    if (id) attrs.id = id[1];
    out.push(body.appendChild(new El(m[1], attrs)));
  }
  return out;
}

test('index.html: 18 controls and the 5 edges of the panel carry a title (the native tooltips that captures showed)', () => {
  const p = page();
  assert.equal(controlsOfIndexHtml(p.body).length, 23);
});

test('protected: no title stays in the page; the words stay as the hint and as the accessible name', () => {
  const p = page();
  const controls = controlsOfIndexHtml(p.body);
  const words = controls.map((c) => c.getAttribute('title'));
  const handle = tips().install({ protect: true, document: p.document, window: p.window, MutationObserver: p.Observer });
  assert.ok(handle, 'install did nothing while protected');
  assert.deepEqual(p.html.querySelectorAll('[title]'), []);
  controls.forEach((c, i) => {
    assert.equal(c.getAttribute('data-cue-tip'), words[i]);
    // Every control keeps a name: its own aria-label, or the title's words.
    assert.ok(c.getAttribute('aria-label'), `${c.getAttribute('id') || c.tagName} has no accessible name`);
  });
  const quit = controls.find((c) => c.getAttribute('id') === 'quit-btn');
  assert.equal(quit.getAttribute('aria-label'), 'Quit cue');
  const send = controls.find((c) => c.getAttribute('id') === 'send-btn');
  assert.equal(send.getAttribute('aria-label'), 'Send', 'an icon-only control keeps its title as its name');
});

test('protected: a title that the page sets later (renderer.js) leaves at once too', () => {
  const p = page();
  const quit = p.body.appendChild(new El('button', { id: 'quit-btn', 'aria-label': 'Quit cue' }));
  const send = p.body.appendChild(new El('button', { id: 'send-btn', title: 'Send' }));
  tips().install({ protect: true, document: p.document, window: p.window, MutationObserver: p.Observer });
  const [obs] = p.observers;
  assert.ok(obs, 'no MutationObserver');
  assert.equal(obs.node, p.html);
  assert.equal(obs.opts.subtree, true);
  assert.equal(obs.opts.childList, true);
  assert.deepEqual(obs.opts.attributeFilter, ['title']);

  quit.setAttribute('title', 'Quit cue (⌘⇧X)');
  send.setAttribute('title', 'Send · ⌘↵ to force answer');
  const added = new El('button', { title: 'Copy this answer' }, 'Copy');
  p.body.appendChild(added);
  obs.cb([
    { type: 'attributes', target: quit },
    { type: 'attributes', target: send },
    { type: 'childList', addedNodes: [added] },
  ]);
  assert.deepEqual(p.html.querySelectorAll('[title]'), []);
  assert.equal(quit.getAttribute('data-cue-tip'), 'Quit cue (⌘⇧X)');
  assert.equal(quit.getAttribute('aria-label'), 'Quit cue', 'its own aria-label stays');
  assert.equal(quit.getAttribute('aria-description'), 'Quit cue (⌘⇧X)');
  assert.equal(send.getAttribute('aria-label'), 'Send · ⌘↵ to force answer', 'the name follows the new words');
  assert.equal(added.getAttribute('aria-label'), null, 'a control with its own text keeps that name');
  assert.equal(added.getAttribute('aria-description'), 'Copy this answer');

  // An empty title takes the hint away.
  quit.setAttribute('title', '');
  obs.cb([{ type: 'attributes', target: quit }]);
  assert.equal(quit.hasAttribute('title'), false);
  assert.equal(quit.hasAttribute('data-cue-tip'), false);
});

test('protected: the page draws the hint itself, inside cue\'s window, and takes it away', async () => {
  const p = page();
  const quit = p.body.appendChild(new El('button', { id: 'quit-btn', title: 'Quit cue (⌘⇧X)', 'aria-label': 'Quit cue' }));
  quit.rect = { left: 820, top: 26, right: 852, bottom: 54, width: 32, height: 28 };
  const { hint } = tips().install({ protect: true, document: p.document, window: p.window, MutationObserver: p.Observer, delayMs: 0 });
  assert.equal(hint.parent, p.body, 'the hint is part of cue\'s own page');
  assert.equal(hint.getAttribute('id') || hint.id, 'cue-tip');
  assert.equal(hint.hidden, true);
  p.listeners.mouseover({ target: quit });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(hint.hidden, false);
  assert.equal(hint.textContent, 'Quit cue (⌘⇧X)');
  assert.deepEqual([hint.style.left, hint.style.top], ['776px', '60px']);
  p.listeners.mouseout({ target: quit, relatedTarget: p.body });
  assert.equal(hint.hidden, true);
  p.listeners.mouseover({ target: quit });
  p.listeners.mousedown({ target: quit });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(hint.hidden, true, 'a press takes the hint away before it shows');
});

test('the hint goes under the control, over it when there is no room, and never past the window', () => {
  const { place } = tips();
  const view = { width: 1280, height: 600 };
  const size = { width: 120, height: 22 };
  assert.deepEqual(place({ left: 820, top: 26, bottom: 54, width: 32 }, size, view), { left: 776, top: 60 });
  assert.deepEqual(place({ left: 400, top: 560, bottom: 590, width: 40 }, size, view), { left: 360, top: 532 });
  assert.deepEqual(place({ left: 1270, top: 10, bottom: 30, width: 8 }, size, view), { left: 1156, top: 36 });
  assert.deepEqual(place({ left: 0, top: 10, bottom: 30, width: 8 }, size, view), { left: 4, top: 36 });
});

test('protection off: the page keeps its titles (native tooltips as before) and nothing is added', () => {
  const p = page();
  const controls = controlsOfIndexHtml(p.body);
  assert.equal(tips().install({ protect: false, document: p.document, window: p.window, MutationObserver: p.Observer }), null);
  assert.equal(p.html.querySelectorAll('[title]').length, controls.length);
  assert.equal(p.observers.length, 0);
  assert.equal(p.body.kids.length, controls.length);
});

test('wiring: main.js tells the page when cue is kept out of captures, and the page installs the guard first', () => {
  const main = readSource('main.js');
  const preload = readSource('preload.js');
  const html = readSource('renderer/index.html');
  const renderer = readSource('renderer/renderer.js');
  const arg = (main.match(/const CAPTURE_PROTECTED_ARG = '([^']+)'/) || [])[1];
  assert.ok(arg, 'main.js has no CAPTURE_PROTECTED_ARG');
  const create = fnFrom(main, 'function createWindow() {');
  assert.match(create, /additionalArguments: captureProtectionOn\(\) \? \[CAPTURE_PROTECTED_ARG\] : \[\]/);
  assert.ok(preload.includes(`captureProtected: process.argv.includes('${arg}')`), 'preload.js does not read the flag');
  const tipsAt = html.indexOf('<script src="tips.js"></script>');
  assert.ok(tipsAt > -1 && tipsAt < html.indexOf('<script src="renderer.js"></script>'), 'index.html loads tips.js after renderer.js');
  const installAt = renderer.indexOf('window.cueTips.install({ protect: !!cue.captureProtected, document, window, MutationObserver });');
  assert.ok(installAt > -1, 'renderer.js does not install the guard');
  assert.ok(installAt < renderer.indexOf('.title = '), 'the guard comes after the first title that renderer.js sets');
});
