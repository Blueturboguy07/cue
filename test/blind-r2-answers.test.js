// Blind test r2 #37 / r2b #24 (raw "#" and "*" marks in answers and the recap) and r2b #25 (no way to copy an
// answer). Repro on Linux with 0.2.21 and a streamed answer "## Your answer ... *Ask* one question back": the
// panel showed "## Your answer" and "*Ask*" as typed.
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { readSource } = require('./source-text');

const renderer = readSource('renderer/renderer.js');
const main = readSource('main.js');

function fnFrom(src, head) {
  const start = src.indexOf(head);
  assert.ok(start > -1, head);
  const end = src.indexOf('\n  }\n', start);
  return src.slice(start, end + 4);
}
const renderMarkdown = (() => {
  const code = renderer.match(/  function esc\(s\) \{[^\n]*\n/)[0] + fnFrom(renderer, '  function renderMarkdown(text) {');
  return vm.runInNewContext(`${code}; renderMarkdown`, {});
})();

test('headings render as a bold line with no "#" marks', () => {
  const html = renderMarkdown('## Your answer\n\nSay it.\n# Recap #\n### Next steps');
  assert.ok(!html.includes('#'), html);
  assert.match(html, /<p class="md-h">Your answer<\/p>/);
  assert.match(html, /<p class="md-h">Recap<\/p>/);
  assert.match(html, /<p class="md-h">Next steps<\/p>/);
});

test('italics render with no "*" or "_" marks; bullets and bold stay as they were', () => {
  const html = renderMarkdown('- *Ask* one question back\n- keep **bold** and _this_\n\nA 2 * 3 sum and snake_case_name stay.');
  assert.match(html, /<li><em>Ask<\/em> one question back<\/li>/);
  assert.match(html, /<strong>bold<\/strong> and <em>this<\/em>/);
  assert.match(html, /A 2 \* 3 sum and snake_case_name stay\./);
});

test('each finished or restored answer gets a Copy button that copies through main; right-click has Copy', () => {
  assert.match(renderer, /function finalizeAi\(\) \{[\s\S]*?addCopyButton\(aiEl\);/);
  assert.match(renderer, /cue\.copyText\(\(\(typeof el\.innerText === 'string' && el\.innerText\) \|\| el\.dataset\.raw \|\| ''\)\.trim\(\)\)/);
  assert.match(readSource('preload.js'), /copyText: \(text\) => ipcRenderer\.send\('clipboard:write', text\)/);
  assert.match(main, /ipcMain\.on\('clipboard:write'[\s\S]*?clipboard\.writeText\(text\)/);
  const fn = main.slice(main.indexOf('function contextMenuFor('), main.indexOf('\n}\n', main.indexOf('function contextMenuFor(')) + 3);
  const contextMenuFor = new Function(`${fn}; return contextMenuFor;`)();
  assert.deepEqual(contextMenuFor({ isEditable: false, selectionText: 'an answer' }).map((i) => i.role), ['copy']);
  assert.deepEqual(contextMenuFor({ isEditable: false, selectionText: '' }), []);
  assert.deepEqual(contextMenuFor({ isEditable: true, selectionText: '' }).map((i) => i.role || i.type), ['cut', 'copy', 'paste', 'separator', 'selectAll']);
  assert.match(main, /win\.webContents\.on\('context-menu'/);
});

test('the sample conversation is labelled and leaves when a real answer starts (r2 #29)', () => {
  assert.match(renderer, /label\.textContent = 'Example — your answers show here';/);
  assert.match(renderer, /cue\.on\('llm:start', \(\{ userBubble, small, category \}\) => \{\n    clearExample\(\);/);
  assert.match(renderer, /function showExample\(\) \{\n[^\n]*\n    if \(messages\.querySelector\('\.response-group'\)\) return;/);
});
