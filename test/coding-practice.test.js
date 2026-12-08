const assert = require('node:assert/strict');
const test = require('node:test');
const { loadMain } = require('./helpers/main-harness');
const { MODES, CODING_NOTES_SYSTEM } = require('../src/prompts');

// main.js runs inside a vm context, so its arrays have a different prototype.
const plain = (x) => JSON.parse(JSON.stringify(x));

const SHOT = 'data:image/jpeg;base64,AAAA';

function setup({ shot = SHOT, maxBytes = 3 * 1024 * 1024 } = {}) {
  const calls = [];
  let n = 0;
  const h = loadMain({ modules: {
    './src/screen': { captureScreenshot: async () => shot + (++n), MAX_DATA_URL_BYTES: maxBytes },
    './src/llm': { createLLM: () => ({ ready: true, stream: async (p) => { calls.push(p); return calls.length === 1 ? 'PINNED: two-sum with a hash map' : 'follow-up answer'; } }) },
  } });
  const statuses = () => h.events.filter((e) => e.channel === 'status').map((e) => e.data.message);
  return { h, calls, statuses };
}

test('Cmd+Shift+H adds screenshots without asking; Cmd+Enter sends them all in one solve', async () => {
  const { h, calls, statuses } = setup();
  h.startCodingSession(); // Cmd+H
  await h.addProblemShot();
  await h.addProblemShot();
  await h.addProblemShot();
  assert.equal(calls.length, 0, 'screenshots alone must not prompt the model');
  assert.match(statuses().at(-1), /3 screenshots in this question/);

  await h.runFeature('say', ''); // Cmd+Enter
  assert.equal(calls.length, 1);
  assert.deepEqual([...calls[0].imageDataUrl], [SHOT + 1, SHOT + 2, SHOT + 3]);
  assert.match(calls[0].turns[0].text, /across these 3 screenshots/);
  assert.match(calls[0].turns[0].text, /reference solution/);
  assert.match(calls[0].system, /demo or practice sessions/);
  assert.match(calls[0].system, /friend role-playing the interviewer/);
  assert.deepEqual(calls[0].system.match(/\*\*\d\. [^*]+\*\*/g), [
    '**1. What to say first**', '**2. How to build it**', '**3. Code**', '**4. One dry run**',
  ]);
  assert.match(calls[0].system, /runnable Python/);
  assert.match(calls[0].system, /INTERVIEWER FOLLOW-UP.*do not repeat the four headings/);
  assert.match(calls[0].system, /The first line is the answer the user says out loud, word for word/);
  assert.doesNotMatch(calls[0].turns[0].text, /Follow-up/);
});

test('every follow-up carries the whole question: all earlier turns, every screenshot, and what was said since', async () => {
  const { h, calls } = setup();
  h.startCodingSession();
  await h.addProblemShot();
  await h.runFeature('say', '');
  h.transcript.push({ channel: 'them', text: 'Any duplicates?', ts: Date.now() });
  await h.runFeature('say', '');
  await h.runFeature('ask', 'what if the input is sorted?'); // typed question
  await h.addProblemShot(); // more of the problem, mid-question
  await h.runFeature('feedback', '');

  assert.equal(calls.length, 4);
  const last = calls[3];
  assert.deepEqual(plain(last.turns.map((t) => t.role)), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user']);
  assert.equal(last.turns[1].text, 'PINNED: two-sum with a hash map');
  assert.match(last.turns[2].text, /Newest question \(answer only this\):\nThem: Any duplicates\?/);
  assert.match(last.turns[4].text, /Question: what if the input is sorted\?/);
  assert.doesNotMatch(last.turns[4].text, /Any duplicates/, 'each turn holds only what was new');
  assert.match(last.turns[6].text, /The last 1 of the 2 attached screenshots are new/);
  assert.match(last.turns[6].text, /Coach my own answer/);
  assert.deepEqual([...last.imageDataUrl], [SHOT + 1, SHOT + 2]);
});

test('coding effort follows the latest request and keeps the solution context for quick replies', async () => {
  const { h, calls } = setup();
  h.startCodingSession();
  await h.addProblemShot();
  await h.runFeature('say', '');
  await h.runFeature('ask', 'What if the input is sorted?');
  h.transcript.push({ channel: 'them', text: 'Explain the time complexity.', ts: Date.now() });
  await h.runFeature('say', '');
  await h.runFeature('answerThis', 'What algorithm did you choose and why?');
  await h.addProblemShot();
  await h.runFeature('say', '');

  assert.deepEqual(calls.map((call) => call.codingEffort), ['low', 'low', 'none', 'none', 'low']);
  assert.match(calls[2].turns[2].text, /Follow-up on the same problem: first line is what I say out loud/);
  assert.equal(calls[2].turns[1].text, 'PINNED: two-sum with a hash map');
  assert.deepEqual([...calls[2].imageDataUrl], [SHOT + 1]);
});

test('Cmd+H again starts a clean question; clearing the transcript ends it', async () => {
  const { h, calls } = setup();
  h.startCodingSession();
  await h.addProblemShot();
  await h.runFeature('say', '');
  h.startCodingSession(); // next question
  await h.runFeature('say', '');
  assert.equal(calls[1].turns.length, 1, 'nothing of the old question');
  assert.equal(calls[1].imageDataUrl, null);
  assert.match(calls[1].system, /competitive programmer/);

  await h.handlers.get('transcript:clear')();
  h.transcript.push({ channel: 'them', text: 'Why this company?', ts: Date.now() });
  await h.runFeature('say', '');
  assert.doesNotMatch(calls[2].system, /competitive programmer/, 'back to normal answers');
});

test('a failed send keeps the question as it was, so Cmd+Enter retries it', async () => {
  const calls = [];
  const h = loadMain({ modules: {
    './src/screen': { captureScreenshot: async () => SHOT, MAX_DATA_URL_BYTES: 1e6 },
    './src/llm': { createLLM: () => ({ ready: true, stream: async (p) => { calls.push(p); if (calls.length === 1) throw new Error('boom'); return 'ok'; } }) },
  } });
  h.startCodingSession();
  await h.addProblemShot();
  await h.runFeature('say', '');
  await h.runFeature('say', '');
  assert.equal(calls[1].turns.length, 1);
  assert.match(calls[1].turns[0].text, /practice problem shown in the screenshot/);
});

test('a screenshot that would push the request past the size rule is refused', async () => {
  const { h, calls, statuses } = setup({ shot: 'x'.repeat(60), maxBytes: 100 });
  await h.addProblemShot(); // no Cmd+H first: the screenshot opens a question itself
  await h.addProblemShot();
  assert.match(statuses().at(-1), /No room for another screenshot/);
  await h.runFeature('say', '');
  assert.equal(calls[0].imageDataUrl.length, 1);
});

test('a long question compacts its older turns into notes; the last two exchanges and the screenshots stay', async () => {
  const calls = [];
  const h = loadMain({ modules: {
    './src/screen': { captureScreenshot: async () => SHOT, MAX_DATA_URL_BYTES: 1e6 },
    './src/llm': { createLLM: () => ({ ready: true, stream: async (p) => {
      calls.push(p);
      return p.system === CODING_NOTES_SYSTEM ? 'NOTES: two-sum, hash map, O(n)' : 'answer ' + calls.length + ' ' + 'x'.repeat(8000);
    } }) },
  } });
  const flush = () => new Promise((r) => setImmediate(r));
  h.startCodingSession();
  await h.addProblemShot();
  await h.runFeature('say', ''); await flush(); // the solve
  await h.runFeature('ask', 'explain the hash map'); await flush();
  assert.equal(calls.filter((c) => c.system === CODING_NOTES_SYSTEM).length, 0, 'short questions are not compacted');
  await h.runFeature('ask', 'why not sort first?'); await flush(); // now over the budget

  const compaction = calls.at(-1);
  assert.equal(compaction.system, CODING_NOTES_SYSTEM);
  assert.match(compaction.turns[0].text, /practice problem shown in the screenshot/);
  assert.doesNotMatch(compaction.turns[0].text, /why not sort first/, 'the last two exchanges are not folded in');

  await h.runFeature('ask', 'reduce the space to O(1)');
  const next = calls.findLast((c) => c.system !== CODING_NOTES_SYSTEM); // this long answer compacts again
  assert.match(next.system, /compacted from its earlier turns:\nNOTES: two-sum, hash map, O\(n\)/);
  assert.equal(next.turns.length, 5, 'two exchanges word for word, then the new question');
  assert.match(next.turns[0].text, /explain the hash map/);
  assert.match(next.turns[4].text, /reduce the space to O\(1\)/);
  assert.deepEqual([...next.imageDataUrl], [SHOT]);
});

test('without a coding question, live modes keep the normal question thread', () => {
  const transcript = [{ channel: 'them', text: 'Why this company?', ts: 1 }];
  for (const mode of ['say', 'assist', 'feedback']) assert.match(MODES[mode].build({ transcript }), /Why this company\?/);
});

test('the OpenAI-style request carries every screenshot, in order', async () => {
  const Module = require('node:module');
  const load = Module._load;
  let sent = null;
  Module._load = function (request, ...rest) {
    if (request === 'openai') return class { constructor() { this.chat = { completions: { create: (req) => { sent = req; return Promise.resolve([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]); } } }; } };
    return load.call(this, request, ...rest);
  };
  try {
    const { createLLM } = require('../src/llm');
    const llm = createLLM({ provider: 'openai', apiKeys: { openai: 'sk-test' }, models: { openai: { fast: 'gpt-test', smart: 'gpt-test' } } });
    await llm.stream({ system: 's', turns: [{ role: 'user', text: 'q' }], imageDataUrl: [SHOT + 1, SHOT + 2], onToken: () => {} });
  } finally { Module._load = load; }
  const urls = sent.messages.at(-1).content.filter((p) => p.type === 'image_url').map((p) => p.image_url.url);
  assert.deepEqual(urls, [SHOT + 1, SHOT + 2]);
});
