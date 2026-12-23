// Blind test r2 #22: on a 1280 x 800 Windows screen the 720 px sign-in view went under the taskbar, so
// "Skip for now" could not be reached. The view and its pop-up now fit the work area of the pointer's screen.
const assert = require('node:assert/strict');
const test = require('node:test');
const { readSource } = require('./source-text');

const gate = readSource('src/publik-gate.js');
const fitToWorkArea = new Function(`${gate.slice(gate.indexOf('function fitToWorkArea('), gate.indexOf('\n}\n', gate.indexOf('function fitToWorkArea(')) + 3)}; return fitToWorkArea;`)();

test('the sign-in view fits a 1280 x 800 screen with a 48 px taskbar, centered', () => {
  const r = fitToWorkArea(480, 720, { x: 0, y: 0, width: 1280, height: 752 });
  assert.equal(r.height, 704);
  assert.equal(r.width, 480);
  assert.ok(r.y >= 0 && r.y + r.height <= 752);
  assert.equal(r.x, 400);
});

test('a big screen keeps the wanted size; no work area keeps it too', () => {
  assert.deepEqual(fitToWorkArea(480, 720, { x: 0, y: 0, width: 1920, height: 1040 }), { width: 480, height: 720, x: 720, y: 160 });
  assert.deepEqual(fitToWorkArea(480, 720, null), { width: 480, height: 720 });
});

test('both windows use it', () => {
  assert.match(gate, /\.\.\.fitToWorkArea\(480, 720, area\)/);
  assert.match(gate, /\.\.\.fitToWorkArea\(500, 680, area\)/);
});
