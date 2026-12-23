// Blind test r2 #10 / r2b #7: after a quit and reopen, cue said "Resumed your meeting" but the answers, the
// recap and the email were gone. Answers are now kept with the open meeting and come back on resume, and the
// status line says what came back.
const assert = require('node:assert/strict');
const test = require('node:test');
const { createMeetingMemory } = require('../src/meeting-memory');
const { readSource } = require('./source-text');

function memStore() {
  const list = [];
  let n = 0;
  return {
    all: () => list,
    add() { const m = { id: 'm' + (++n), startedAt: 1000, transcript: [] }; list.push(m); return m; },
    get: (id) => list.find((m) => m.id === id),
    update(id, patch) { const m = list.find((x) => x.id === id); Object.assign(m, patch); return m; },
    addTurn(id, t) { list.find((m) => m.id === id).transcript.push(t); },
    prune() {}, recentSummaries: () => [], flush() {}
  };
}

test('answers are kept with the open meeting and come back after a reopen', () => {
  const store = memStore();
  let t = 10_000;
  const first = createMeetingMemory({ store, llmFactory: () => null, now: () => t });
  assert.equal(first.onAnswer({ mode: 'say', text: 'too early' }), false, 'no meeting yet: not kept');
  first.onTurn({ channel: 'them', text: 'Tell me about yourself.', ts: t });
  assert.equal(first.onAnswer({ mode: 'say', userBubble: 'What should I say?', text: 'Start with your role.' }), true);
  assert.equal(first.onAnswer({ mode: 'recap', text: '   ' }), false, 'an empty answer is not kept');
  first.onAnswer({ mode: 'recap', userBubble: 'Recap', text: '## Recap\n- role' });
  first.flush();
  t += 5 * 60 * 1000; // reopen 5 minutes later
  const second = createMeetingMemory({ store, llmFactory: () => null, now: () => t });
  assert.equal(second.resumeOpen().length, 1);
  assert.deepEqual(second.resumedAnswers().map((a) => [a.mode, a.text]), [['say', 'Start with your role.'], ['recap', '## Recap\n- role']]);
});

test('at most 20 answers are kept per meeting; a stale meeting gives no answers back', () => {
  const store = memStore();
  let t = 10_000;
  const mem = createMeetingMemory({ store, llmFactory: () => null, now: () => t });
  mem.onTurn({ channel: 'you', text: 'hi', ts: t });
  for (let i = 0; i < 25; i++) mem.onAnswer({ mode: 'ask', text: 'a' + i });
  assert.equal(store.all()[0].answers.length, 20);
  assert.equal(store.all()[0].answers[0].text, 'a5');
  t += 31 * 60 * 1000;
  const later = createMeetingMemory({ store, llmFactory: () => null, now: () => t });
  assert.deepEqual(later.resumeOpen(), []);
  assert.deepEqual(later.resumedAnswers(), []);
});

test('main keeps each finished answer and says exactly what came back', () => {
  const main = readSource('main.js');
  assert.match(main, /answerText \+= t;/);
  assert.match(main, /meetingMemory\.onAnswer\(\{ ts: Date\.now\(\), mode, userBubble, category, small: !!def\.small, text: answerText \}\)/);
  assert.match(main, /send\('answers:restore', \{ answers \}\)/);
  const fn = main.slice(main.indexOf('function resumedMessage('), main.indexOf('\n}\n', main.indexOf('function resumedMessage(')) + 3);
  const resumedMessage = new Function(`${fn}; return resumedMessage;`)();
  assert.equal(resumedMessage(5, 12, 3), 'Resumed your meeting from 5 min ago: 12 transcript lines and 3 answers are back.');
  assert.equal(resumedMessage(1, 1, 0), 'Resumed your meeting from 1 min ago: 1 transcript line is back.');
  assert.ok(readSource('preload.js').includes("'answers:restore'"));
});
