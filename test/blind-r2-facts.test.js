// Blind test r2 #11 / r2b #8: spoken answers invented the person's employer, results and numbers, and the
// numbers changed from answer to answer. r2b #23: an answer began with "Here's your confident reply:".
const assert = require('node:assert/strict');
const test = require('node:test');
const { MODES } = require('../src/prompts');
const { readSource } = require('./source-text');

for (const mode of ['assist', 'say', 'ask', 'answerThis']) {
  test(`${mode}: only the person's facts, blanks for the rest, no lead-in, no call for metrics`, () => {
    const p = MODES[mode].buildSystem('', null);
    assert.match(p, /Never invent an employer, a job title, a project, a number, a percent, an amount or a date\./);
    assert.match(p, /\[your result\]/);
    assert.match(p, /no lead-in such as "Here's your reply:"/);
    assert.doesNotMatch(p, /metric/i);
  });
}

test('say: 2–3 short sentences', () => {
  assert.match(MODES.say.buildSystem('', null), /2–3 short sentences/);
});

test('the interview context never asks for a "plausible story"', () => {
  const src = readSource('src/interview-context.js');
  assert.doesNotMatch(src, /plausible story/);
  assert.match(src, /never invent one\.\)/);
});
