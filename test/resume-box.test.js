const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

// Bug report Dec 16 2026 (Windows): "It is not giving me an option to add
// 'tailor answers to your background' for my resume." The Sep 22 settings trim
// removed the résumé box while the README still promised it and the answer
// engine still reads settings.resumeText. The box is back on its own tab.

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
const rendererSrc = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
const preloadSrc = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const { buildInterviewContext } = require('../src/interview-context');

test('Settings has a Résumé tab with the box the README names', () => {
  assert.match(html, /<button class="s-tab" data-tab="resume">📄 Résumé<\/button>/);
  assert.match(html, /data-pane="resume"/);
  assert.match(html, /<textarea id="resume-text"/);
  assert.match(html, /id="upload-resume-btn"/);
  const label = 'Résumé / professional background';
  assert.ok(html.includes(label), 'the label in Settings');
  assert.ok(readme.includes(`**${label}**`), 'the README names the same label');
});

test('the box loads from and saves to settings.resumeText', () => {
  assert.match(rendererSrc, /\$\('#resume-text'\)\.value = settings\.resumeText \|\| '';/);
  assert.match(rendererSrc, /settings\.resumeText = \$\('#resume-text'\)\.value\.trim\(\);/);
});

test('Import PDF/DOCX uses the existing main-process picker', () => {
  assert.match(preloadSrc, /pickProfileDocument: \(\) => ipcRenderer\.invoke\('profile:pickDocument'\)/);
  assert.match(rendererSrc, /cue\.pickProfileDocument\(\)/);
});

test('a saved résumé reaches the answer prompt', () => {
  const settings = { resumeText: 'Jane Doe\nExperience\nSoftware Engineer at Acme, 2021-2024. Built the billing service.' };
  const block = buildInterviewContext(settings, 'answer', [{ speaker: 'them', text: 'Walk me through your resume.' }]);
  assert.ok(String(block || '').includes('Acme'), 'the résumé text is in the context block');
});
