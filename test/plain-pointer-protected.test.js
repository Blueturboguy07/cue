// 0.2.25 Mac check (i25b-cue-mac-12130742, 0026-0038): with cue hidden from screen shares, the capture left cue's
// window out but showed the POINTER: a pointing hand over each hidden control and an open hand over "Drag", on
// what looked like an empty part of the screen. Owner's choice (Dec 13): the plain arrow while protection is on.
// While protected, renderer.js puts `capture-protected` on <html>, and one styles.css rule makes the pointer the
// arrow over the root and every element (no hand, no grab hand, no I-beam, no resize shape). Protection off and
// Linux: no class, the pointer as before.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readSource, fnFrom } = require('./source-text');

const CLASS = 'capture-protected';

// The rules of a style sheet: [{ selectors: [...], body: '...' }] (comments removed; @-rules kept flat).
function rules(css) {
  const out = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(text))) {
    out.push({ selectors: m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean), body: m[2] });
  }
  return out;
}
const decl = (body, prop) => {
  const m = body.match(new RegExp(`(?:^|;|\\s)${prop}\\s*:\\s*([^;]+)`));
  return m ? m[1].trim().replace(/\s+/g, ' ') : null;
};

test('styles.css: while protected, the arrow over the root and every element, and no resize grip', () => {
  const css = readSource('renderer/styles.css');
  const rule = rules(css).find((r) => r.selectors.includes(`html.${CLASS}`));
  assert.ok(rule, `styles.css has no rule for html.${CLASS}`);
  for (const sel of [`html.${CLASS}`, `html.${CLASS} *`, `html.${CLASS} *::before`, `html.${CLASS} *::after`]) {
    assert.ok(rule.selectors.includes(sel), `the rule does not cover ${sel}`);
  }
  assert.equal(decl(rule.body, 'cursor'), 'default !important');
  // Chromium picks the resize shape over a grip (a textarea with `resize`) before it reads `cursor`.
  assert.equal(decl(rule.body, 'resize'), 'none !important');
});

test('styles.css: no other rule can beat the arrow (no other !important cursor), and grips exist only off', () => {
  const all = rules(readSource('renderer/styles.css'));
  const important = all.filter((r) => /cursor\s*:[^;]*!important/.test(r.body));
  assert.equal(important.length, 1, 'another !important cursor rule would beat the protected arrow');
  // The page today has hands, grab hands and a resize grip with protection off: the rule above must cover them.
  const shapes = new Set(all.map((r) => decl(r.body, 'cursor')).filter(Boolean));
  for (const s of ['pointer', 'grab', 'grabbing']) assert.ok(shapes.has(s), `expected a "${s}" pointer in the page`);
  assert.ok(all.some((r) => decl(r.body, 'resize') === 'vertical'), 'expected the settings textarea grip');
});

test('the main page sets no pointer outside styles.css and has no native drag area', () => {
  const html = readSource('renderer/index.html');
  assert.doesNotMatch(html, /cursor\s*:[^;"]*!important/, 'an inline !important cursor in index.html');
  // A -webkit-app-region: drag area is handled by the system, not by the page's cursor rule.
  assert.doesNotMatch(html, /app-region\s*:\s*drag/);
  assert.doesNotMatch(readSource('renderer/styles.css'), /app-region\s*:\s*drag/);
  for (const f of ['renderer/renderer.js', 'renderer/tips.js', 'renderer/publik-card.js', 'renderer/icons.js']) {
    const src = readSource(f);
    assert.doesNotMatch(src, /\.cursor\s*=|setProperty\(\s*['"]cursor/, `${f} sets a cursor from JavaScript`);
    assert.doesNotMatch(src, /cursor\s*:[^;'"`]*!important/, `${f} writes an !important cursor`);
  }
});

test('renderer.js: the class goes on <html> exactly when cue is kept out of captures, before any control works', () => {
  const renderer = readSource('renderer/renderer.js');
  const line = `if (cue.captureProtected) document.documentElement.classList.add('${CLASS}');`;
  const at = renderer.indexOf(line);
  assert.ok(at > -1, 'renderer.js does not add the class while protected');
  const ops = renderer.match(new RegExp(`classList\\.\\w+\\(\\s*['"]${CLASS}['"]`, 'g')) || [];
  assert.equal(ops.length, 1, 'the class is set in one place only (never removed or toggled)');
  assert.ok(at < renderer.indexOf("quitButton.addEventListener('click'"), 'the class is set before the first control works');
  // Run the line against a stand-in document: protected adds the class, not protected leaves <html> as it is.
  for (const protectedOn of [true, false]) {
    const list = new Set();
    const document = { documentElement: { classList: { add: (c) => list.add(c) } } };
    new Function('cue', 'document', line)({ captureProtected: protectedOn }, document);
    assert.deepEqual([...list], protectedOn ? [CLASS] : []);
  }
});

test('every protected cue window is the main page: only the main window gets setContentProtection', () => {
  const main = readSource('main.js');
  const calls = main.match(/^\s*[\w.]+\.setContentProtection\(true\);/gm) || []; // code lines, not comments
  assert.equal(calls.length, 1);
  const create = fnFrom(main, 'function createWindow() {');
  assert.ok(create.includes('win.setContentProtection(true);'), 'the protected window is not the main window');
  assert.ok(create.includes("win.loadFile(path.join(__dirname, 'renderer', 'index.html'));"), 'main window page');
  const preload = readSource('preload.js');
  assert.match(preload, /captureProtected: process\.argv\.includes\('--cue-capture-protected'\)/);
});
