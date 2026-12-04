const assert = require('node:assert/strict');
const test = require('node:test');
const { AdaptiveVAD } = require('../src/vad');

function samples(amplitude, count) {
  const b = Buffer.alloc(count * 2);
  for (let o = 0; o < b.length; o += 2) b.writeInt16LE(amplitude, o);
  return b;
}

test('carries partial frames across chunks instead of dropping them', () => {
  const vad = new AdaptiveVAD();
  let frames = 0;
  const original = vad._processFrame.bind(vad);
  vad._processFrame = (e) => { frames += 1; original(e); };
  // 10 chunks of 1600 samples = 16000 samples = 33.33 frames of 480.
  for (let i = 0; i < 10; i += 1) vad.processChunk(samples(0, 1600));
  assert.equal(frames, 33);
  assert.equal(vad._carry.length, (16000 - 33 * 480) * 2);
});

test('reset clears the carried partial frame', () => {
  const vad = new AdaptiveVAD();
  vad.processChunk(samples(0, 500));
  assert.ok(vad._carry);
  vad.reset();
  assert.equal(vad._carry, null);
});
