// Blind test r2b #5 (Meeting audio off, never asked), #9 (the macOS "private window picker" box came in the
// middle of a call), #10 (turning Meeting audio on during a session did nothing until the next Start session)
// and #27 (the tour asked again for permissions cue already had).
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { readSource } = require('./source-text');

const renderer = readSource('renderer/renderer.js');
const main = readSource('main.js');

function macStep(settings) {
  const src = renderer.slice(renderer.indexOf('  function macSetupStep() {'), renderer.indexOf('  const OB_STEPS = ['));
  return vm.runInNewContext(`${src}; macSetupStep()`, { settings, cue: {}, setMeetingAudio: () => {} });
}

test('macOS: the setup step replaces the permission ask with the screen check and the Meeting audio question', () => {
  assert.match(renderer, /if \(isMac\) OB_STEPS\.splice\(OB_STEPS\.findIndex\(\(st\) => st\.permissions\), 1, macSetupStep\(\)\);/);
  const off = macStep({ meetingAudio: false });
  assert.equal(off.permissions, true);
  assert.match(off.body, /bypass the system private window picker/);
  assert.match(off.body, /screen-recording indicator/);
  assert.deepEqual(JSON.parse(JSON.stringify(off.buttons.map((b) => b.label))), ['Check screen access', 'Turn Meeting audio on']);
  assert.equal(macStep({ meetingAudio: true }).buttons[1].label, 'Meeting audio is on ✓');
  // The check uses the answers' own capture path (screencapture on macOS), not a desktopCapturer thumbnail:
  // on the Intel Mac test machine the thumbnail said "No screen access yet" with access on.
  assert.match(main, /ipcMain\.handle\('screen:check', async \(\) => \{\n  try \{\n    return \{ ok: !!\(await captureScreenshot\(\)\) \};/);
  assert.match(readSource('preload.js'), /checkScreen: \(\) => ipcRenderer\.invoke\('screen:check'\)/);
});

test('Meeting audio applies at once during a session, from the Settings switch, the setup step and the note', () => {
  const fn = renderer.slice(renderer.indexOf('  async function setMeetingAudio(on) {'), renderer.indexOf('  function stopSystemAudio() {'));
  assert.match(fn, /await cue\.settingsSet\(\{ meetingAudio: !!on \}\)/);
  assert.match(fn, /if \(on\) \{ try \{ await startSystemAudio\(\); \}[^\n]*\} else stopSystemAudio\(\);/);
  assert.match(renderer, /if \(on !== !!settings\.meetingAudio\) setMeetingAudio\(on\);/);
  assert.match(renderer, /turnOn\.textContent = 'Turn Meeting audio on';/);
  assert.match(renderer, /showStatus\('Meeting audio is off: cue hears only your microphone, not the other people in the call\./);
});
