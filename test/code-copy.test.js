const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// Copy button on fenced code blocks in an answer.
const rendererSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8').replace(/\r\n/g, '\n');

function renderMarkdown() {
  const start = rendererSrc.indexOf('  function renderMarkdown(text) {');
  const end = rendererSrc.indexOf('\n  }\n', start);
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return new Function('esc', rendererSrc.slice(start, end + 4) + '; return renderMarkdown;')(esc);
}

test('markdown: a fenced code block gets a language label and a copy button; inline code does not', () => {
  const html = renderMarkdown()('Use `dict` here.\n```python\ndef two_sum(nums):\n    return {}\n```\n```\nplain\n```');
  assert.equal((html.match(/class="code-copy"/g) || []).length, 2, 'one button per fenced block');
  assert.match(html, /<div class="code-block"><div class="code-head"><span class="code-lang">python<\/span><button type="button" class="code-copy"[^>]*><\/button><\/div><pre><code>def two_sum\(nums\):\n    return \{\}\n<\/code><\/pre><\/div>/);
  assert.match(html, /<span class="code-lang"><\/span>/, 'a fence with no language has an empty label');
  assert.match(html, /<p>Use <code>dict<\/code> here\.<\/p>/);
  const unclosed = renderMarkdown()('```js\nconst a = 1;');
  assert.match(unclosed, /<\/code><\/pre><\/div>$/, 'an unclosed fence still closes its block');
});

test('copy button: main writes the clipboard; the renderer copies only the code', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /ipcMain\.handle\('clipboard:write'[\s\S]*?clipboard\.writeText\(text\)/);
  const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  assert.match(preload, /copyText: \(text\) => ipcRenderer\.invoke\('clipboard:write', text\)/);
  assert.match(rendererSrc, /btn\.closest\('\.code-block'\)\.querySelector\('pre code'\)/);
  assert.match(rendererSrc, /decorateCodeBlocks\(aiEl\);/);
});
