// Blind test r2 #41 and r2b #28: the Audio tab used words that people do not know ("Speech-to-text provider",
// "whisper.cpp runtime", "loopback capture", a red "Not prepared" and "...runtime for darwin-arm64 is missing").
const assert = require('node:assert/strict');
const test = require('node:test');
const { readSource } = require('./source-text');

test('the Audio tab uses plain words and says that Auto works for most people', () => {
  const html = readSource('renderer/index.html');
  const renderer = readSource('renderer/renderer.js');
  assert.match(html, /<label class="s-label">Transcription <span class="s-hint">Auto works for most people<\/span><\/label>/);
  assert.match(html, /<span class="s-label">Local transcription on this computer<\/span>/);
  for (const word of ['Speech-to-text provider', 'whisper.cpp runtime', "whisper.cpp's default"]) assert.ok(!html.includes(word), word);
  assert.ok(!renderer.includes('loopback capture shows'));
  assert.ok(!renderer.includes("'Not prepared'"));
  assert.match(renderer, /runtimeBadge\.textContent = whisperOverview\.runtime\.available \? 'Ready' : 'Not in this download';/);
  assert.match(renderer, /'Local transcription is not part of this download\. Auto, OpenAI and Custom work without it\.'/);
});

test('Recap with no transcript names Start session and a stopped transcription (r2b #31)', () => {
  const main = readSource('main.js');
  assert.ok(!main.includes('listen button'));
  assert.match(main, /'Nothing captured yet\. Click Start session in the top bar so cue can hear the conversation, then try again\.'/);
  assert.match(main, /\(sttDisabled\n\s+\? 'Nothing was transcribed: transcription stopped\. The note at the top of cue says why\.'/);
});

test('the last heard line stays in the panel during a session (r2 #43)', () => {
  const renderer = readSource('renderer/renderer.js');
  const fn = renderer.slice(renderer.indexOf('  function showHeardLine(channel, text) {'), renderer.indexOf("  cue.on('stt:interim'"));
  assert.match(fn, /if \(!\$\('#stop-btn'\)\.classList\.contains\('active'\)\) return;/);
  assert.match(fn, /el\.textContent = `\$\{channel === 'them' \? 'Them' : 'You'\}: \$\{text\}`;/);
  assert.match(renderer, /appendTranscriptHistoryTurn\(channel, text, false\);\n    showHeardLine\(channel, text\.trim\(\)\);/);
  assert.match(renderer, /if \(text\) showHeardLine\(channel, text\);/);
});

test('the API provider buttons wrap to a second row, none is cut off (r2b #33)', () => {
  assert.match(readSource('renderer/index.html'), /<div class="s-seg s-seg-wrap" id="provider-seg">/);
});
