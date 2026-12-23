// Blind test round r2, problem 1: cue's window let every click pass through to the window behind it
// (all 4 Linux sessions from the first use; all 3 Windows sessions after a quit and reopen).
// Linux: X11 forwards no mouse moves to a window that ignores the mouse, so the renderer never learned
// that the pointer was over its UI again. Repro on a clean Ubuntu 24.04 machine: 0.2.21, "Start session"
// click went to Firefox. The fix is checked there by hand (fix notes); these tests lock the wiring.
const assert = require('node:assert/strict');
const test = require('node:test');
const { readSource } = require('./source-text');

const main = readSource('main.js');
const preload = readSource('preload.js');
const renderer = readSource('renderer/renderer.js');

test('Linux never makes the window ignore the mouse; its shape is cue\'s UI instead', () => {
  assert.match(main, /mouseIgnored = !!v && !isLinux;/);
  assert.match(main, /ipcMain\.on\('window:shape'/);
  assert.match(main, /win\.setShape\(clean\.length \? clean : \[\{ x: 0, y: 0, width: 1, height: 1 \}\]\)/);
  assert.match(preload, /setWindowShape: \(rects\) => ipcRenderer\.send\('window:shape', rects\)/);
  const block = renderer.slice(renderer.indexOf("if (cue.platform === 'linux') {\n    const SHAPE_PARTS"));
  assert.ok(block.length > 0, 'renderer sends the window shape on Linux');
  for (const part of ['#toolbar', '#panel-wrap', '#transcript-sidebar', '#settings-scrim', '#onboard-scrim', '#consent-scrim', '#update-scrim', '#opacity-popover']) {
    assert.ok(block.slice(0, 400).includes(part), `${part} is part of the window shape`);
  }
});

test('while the window ignores the mouse, main watches the pointer and tells the renderer', () => {
  assert.match(main, /if \(mouseIgnored\) startCursorWatch\(\); else stopCursorWatch\(\);/);
  assert.match(main, /win\.webContents\.send\('cursor:point', point\)/);
  assert.ok(preload.includes("'cursor:point'"), 'preload lets cursor:point through');
  assert.match(renderer, /cue\.on\('cursor:point', \(p\) => \{ if \(p && ignoring\) pointerAt\(p\.x, p\.y\); \}\)/);
  assert.match(renderer, /document\.addEventListener\('mousemove', \(e\) => pointerAt\(e\.clientX, e\.clientY\)\)/);
});
