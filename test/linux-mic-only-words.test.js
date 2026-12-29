// Issue 58: on Linux cue gets no sound from the other people in a call, so its words must not say that it does.
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { readSource } = require('./source-text');

const renderer = readSource('renderer/renderer.js');
const readme = readSource('README.md');

// The expression that starts after `head` and ends before `tail`, run as on the given system.
function words(head, tail, platform) {
  const from = renderer.indexOf(head);
  assert.ok(from >= 0, head);
  const expr = renderer.slice(from + head.length, renderer.indexOf(tail, from + head.length));
  return vm.runInNewContext(`(${expr})`, { isLinux: platform === 'linux', isMac: platform === 'darwin', isWindows: platform === 'win32', cue: { platform } });
}

const CASES = [
  ['welcome step', "title: 'Welcome to cue',\n      body: ", ',\n      welcome: true'],
  ['publik welcome', 'const WELCOME_SUB = ', ';\n'],
  ['Meeting audio note in Settings', 'meetingAudioNote.textContent = ', ';\n'],
  ['no loopback track note', "stream.getTracks().forEach((t) => t.stop());\n        showStatus(", ');\n']
];

for (const [name, head, tail] of CASES) {
  test(`Linux: the ${name} says microphone only`, () => {
    const text = words(head, tail, 'linux');
    assert.ok(!/hears? your meetings|also transcribes|macOS|Share audio/.test(text), text);
    assert.match(text, /only your microphone|your microphone only/);
  });
}

test('Linux: macOS and Windows keep their words', () => {
  for (const platform of ['darwin', 'win32']) {
    assert.match(words(CASES[1][1], CASES[1][2], platform), /hears your meetings/);
  }
  assert.match(words(CASES[2][1], CASES[2][2], 'win32'), /also transcribes the other people/);
});

test('Linux: the Settings hint and the README say microphone only', () => {
  assert.match(renderer, /if \(isLinux\) \$\('#meeting-audio-hint'\)\.textContent = 'not available on Linux';/);
  assert.match(readSource('renderer/index.html'), /<span class="s-hint" id="meeting-audio-hint">/);
  assert.match(readme, /On Linux, cue hears your microphone only/);
});
