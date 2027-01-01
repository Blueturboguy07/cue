const assert = require('node:assert/strict');
const test = require('node:test');
const {
  createContext,
  isQuestion,
  updateContext,
  contextAt,
  CONTEXT_HEARTBEAT_MS,
} = require('../src/eye-contact-context.js');

const VALID_STATES = new Set(['idle', 'listening', 'asked', 'speaking']);
const SPEAKING_HOLD_MS = 1_500;
const ASKED_WINDOW_MS = 8_000;
const LISTENING_WINDOW_MS = 10_000;

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
  }
  return value;
}

function step(state, event, now) {
  const frozenState = deepFreeze(state);
  const frozenEvent = deepFreeze(event);
  const before = JSON.stringify(frozenState);
  const next = updateContext(frozenState, frozenEvent, now);
  assert.equal(JSON.stringify(frozenState), before, 'updateContext mutated previous state');
  return next;
}

function runTimeline(events) {
  let state = createContext();
  for (const [now, event] of events) {
    state = step(state, event, now);
  }
  return state;
}

function assertOnlyTimestampsAndFlags(state) {
  assert.ok(state && typeof state === 'object', 'state must be an object');
  const entries = Object.entries(state);
  assert.ok(entries.length > 0, 'state must not be empty');
  for (const [key, val] of entries) {
    const ok =
      typeof val === 'boolean' ||
      (typeof val === 'number' && !Number.isNaN(val));
    assert.ok(
      ok,
      `state.${key} must be a real boolean or non-NaN number, got ${typeof val} (${String(val)})`
    );
  }
}

function makeRng(seed) {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x100000000;
  };
}

test('exports contract functions and 2000 ms heartbeat constant', () => {
  assert.equal(typeof createContext, 'function');
  assert.equal(typeof isQuestion, 'function');
  assert.equal(typeof updateContext, 'function');
  assert.equal(typeof contextAt, 'function');
  assert.equal(CONTEXT_HEARTBEAT_MS, 2000);

  const fresh = createContext();
  assertOnlyTimestampsAndFlags(fresh);
  assert.equal(contextAt(fresh, 0), 'idle');
  assert.equal(contextAt(fresh, 50_000), 'idle');
});

test('isQuestion covers question marks, every question word, every helper verb with subjects, and negative statements', () => {
  // Explicit question marks.
  for (const text of [
    'Really?',
    'Wait, fifty seats?',
    'Sounds good, right?',
    'How does your pricing work?',
  ]) {
    assert.equal(isQuestion(text), true, `expected question mark match: "${text}"`);
  }

  // Every documented question word (who, what, where, when, why, how, which).
  const questionWords = [
    'who handles onboarding for enterprise accounts',
    'Who is on the security review team',
    'what is your security posture',
    '  What happens if the camera disconnects  ',
    'where is customer data stored',
    'Where does inference run on macOS',
    'when can we roll this out to the team',
    'When does the annual contract renew',
    'why did you choose local inference',
    'Why is there no NVIDIA requirement',
    'how does this integrate with Salesforce',
    'HOW fast is the frame latency',
    'which tier fits fifty seats',
    'Which display should hold the answer window',
  ];
  for (const text of questionWords) {
    assert.equal(isQuestion(text), true, `expected question word match: "${text}"`);
  }

  // Every documented helper verb paired with multiple documented subjects
  // (you, it, there, this, the, we, they).
  const helperVerbCases = [
    // can
    'can you walk me through deployment',
    'can it run without an NVIDIA GPU',
    'can we test this on Zoom and Teams',
    'can the team configure answer width',
    // could
    'could you share an implementation timeline',
    'could it work on an Intel Mac',
    'could they manage seats centrally',
    'could this replace our current setup',
    // would
    'would you recommend the team plan',
    'would it slow down screen sharing',
    'would there be an onboarding fee',
    'would the virtual camera need approval',
    // will
    'will you support SAML single sign on',
    'will it work on Windows 11',
    'will they see any video watermark',
    'will this run fully offline',
    // should
    'should we move the answer window under the lens',
    'should you install the extension first',
    'should the reps enable it by default',
    'should they restart Zoom after setup',
    // do
    'do you support annual billing',
    'do we need a dedicated GPU',
    'do they store any video frames',
    'do the settings sync across profiles',
    // does
    'does it run locally on Apple silicon',
    'does this require cloud transcription',
    'does the helper open any network ports',
    // did
    'did you test this with Google Meet',
    'did it pass the security audit',
    'did they finish the rollout last month',
    'did we send the updated pricing deck',
    // are
    'are you SOC2 certified',
    'are there per seat minimums',
    'are they using macOS 13 or newer',
    'are we able to disable it mid call',
    // is
    'is there an annual billing option',
    'is it off by default for fresh profiles',
    'is this compatible with Microsoft Teams',
    'is the preview window separate from Cue',
    // was
    'was it tested on a standard MacBook',
    'was there any drop in frame rate',
    'was this included in the latest release',
    'was the camera extension signed',
    // were
    'were you able to reproduce the glare warning',
    'were there any permissions prompts',
    'were they running the latest build',
    'were the reps happy with the latency',
    // have
    'have you deployed with finance teams before',
    'have we cleared the legal terms',
    'have they tried the virtual camera',
    'have the models been quantized',
    // has
    'has it been audited for privacy',
    'has this shipped to all Mac users',
    'has the team reviewed the contract',
    'has there been any change in pricing',
  ];
  for (const text of helperVerbCases) {
    assert.equal(isQuestion(text), true, `expected helper verb + subject match: "${text}"`);
  }

  // Case-insensitivity and leading whitespace on helper verbs.
  assert.equal(isQuestion('   IS THERE a free trial   '), true);
  assert.equal(isQuestion('  Have You seen our demo  '), true);

  // Statements, prefix traps, and helper verbs without subjects must stay false.
  const nonQuestions = [
    '',
    '   ',
    'Thanks for joining the call today',
    'We have about fifty account executives',
    'Our fiscal quarter closes next Friday',
    'Sounds good to me',
    'Let us review the rollout plan',
    'That makes complete sense',
    // Question-word prefix traps (must respect word boundaries).
    'however we can schedule next week',
    'whatever works best for your team',
    'wholesale pricing applies to distributors',
    'whereas the enterprise plan includes SSO',
    'whichever option you prefer works for us',
    // Helper verbs NOT followed by a subject (imperatives / fragments / statements).
    'do not worry about that right now',
    'have a great rest of your afternoon',
    'will definitely follow up by email tomorrow',
    'can definitely make that timeline work',
    'could easily be pushed to next quarter',
    'would love to see a follow up note',
    'should probably wait until Monday',
    'is really helpful to see in action',
    'are looking forward to working together',
    'was hoping to wrap up early today',
    'were planning to expand in Q3',
    'does not require any extra hardware',
    'did really well in the pilot',
    'has been working smoothly all week',
  ];
  for (const text of nonQuestions) {
    assert.equal(isQuestion(text), false, `expected non-question: "${text}"`);
  }
  assert.equal(isQuestion(null), false);
  assert.equal(isQuestion(undefined), false);
});

test('window edges: speaking holdover (1500 ms), asked (8000 ms), and listening (10000 ms) are [start, end)', () => {
  // 1. Speaking holdover: [end, end + 1500)
  {
    let state = createContext();
    state = step(state, { type: 'vad', channel: 'you', speaking: true }, 1_000);
    state = step(state, { type: 'vad', channel: 'you', speaking: false }, 5_000);

    assert.equal(contextAt(state, 5_000), 'speaking', 'speaking holdover start must be included');
    assert.equal(contextAt(state, 6_499), 'speaking', 'speaking holdover at +1499 ms must stay speaking');
    assert.equal(contextAt(state, 6_500), 'listening', 'speaking holdover at +1500 ms must be excluded');
    // Listening tail from last activity at 5_000 is [5_000, 15_000).
    assert.equal(contextAt(state, 14_999), 'listening', 'listening tail at +9999 ms must stay listening');
    assert.equal(contextAt(state, 15_000), 'idle', 'listening tail at +10000 ms must be excluded');
  }

  // 2. Question window: [t, t + 8000)
  {
    let state = createContext();
    state = step(
      state,
      { type: 'transcript', channel: 'them', text: 'How does deployment work?' },
      3_000
    );
    assert.equal(contextAt(state, 2_999), 'idle', 'before question timestamp must not be asked');
    assert.equal(contextAt(state, 3_000), 'asked', 'question start must be included');
    assert.equal(contextAt(state, 10_999), 'asked', 'question window at +7999 ms must stay asked');
    assert.equal(contextAt(state, 11_000), 'listening', 'question window at +8000 ms must be excluded');
    // Question transcript is also a them transcript (activity at 3_000): listening until 13_000.
    assert.equal(contextAt(state, 12_999), 'listening');
    assert.equal(contextAt(state, 13_000), 'idle');
  }

  // 3. Listening tail from non-question them transcript: [t, t + 10000)
  {
    let state = createContext();
    state = step(
      state,
      { type: 'transcript', channel: 'them', text: 'We have fifty reps on Zoom.' },
      4_000
    );
    assert.equal(contextAt(state, 3_999), 'idle', 'before activity timestamp must be idle');
    assert.equal(contextAt(state, 4_000), 'listening', 'any them transcript starts listening at t');
    assert.equal(contextAt(state, 13_999), 'listening', 'listening at +9999 ms must stay listening');
    assert.equal(contextAt(state, 14_000), 'idle', 'listening at +10000 ms must be excluded');
  }

  // 4. Non-question them transcript refreshes an earlier VAD listening tail.
  {
    let state = createContext();
    state = step(state, { type: 'vad', channel: 'them', speaking: true }, 1_000);
    state = step(state, { type: 'vad', channel: 'them', speaking: false }, 2_000);
    state = step(
      state,
      { type: 'transcript', channel: 'them', text: 'Sounds good to me.' },
      9_000
    );
    // Past 2_000 + 10_000 = 12_000, still listening because transcript at 9_000 counts as activity.
    assert.equal(contextAt(state, 12_500), 'listening');
    assert.equal(contextAt(state, 18_999), 'listening');
    assert.equal(contextAt(state, 19_000), 'idle');
  }

  // 5. Spurious vad(you, false) from idle must not enter speaking.
  {
    let state = createContext();
    state = step(state, { type: 'vad', channel: 'you', speaking: false }, 2_000);
    assert.notEqual(contextAt(state, 2_000), 'speaking');
    assert.notEqual(contextAt(state, 2_500), 'speaking');
  }
});

test('scenario: prospect asks a question and user answers by reading for 30 seconds with short breaths', () => {
  let state = createContext();
  assert.equal(contextAt(state, 0), 'idle');

  // Prospect speaks and asks a question.
  state = step(state, { type: 'vad', channel: 'them', speaking: true }, 1_000);
  assert.equal(contextAt(state, 2_500), 'listening');
  state = step(state, { type: 'vad', channel: 'them', speaking: false }, 3_500);
  state = step(
    state,
    { type: 'transcript', channel: 'them', text: 'How does your enterprise pricing work?' },
    4_000
  );
  assert.equal(contextAt(state, 4_000), 'asked');
  assert.equal(contextAt(state, 4_500), 'asked');

  // User reads an answer for 30 seconds (5_000..35_000) with short breaths.
  state = step(state, { type: 'vad', channel: 'you', speaking: true }, 5_000);
  assert.equal(contextAt(state, 5_000), 'speaking');
  assert.equal(contextAt(state, 8_500), 'speaking');

  // Breath #1 at t=9_000..9_400 (400 ms < 1500 ms holdover): stays speaking, no flicker to asked.
  state = step(state, { type: 'vad', channel: 'you', speaking: false }, 9_000);
  assert.equal(contextAt(state, 9_000), 'speaking');
  assert.equal(contextAt(state, 9_200), 'speaking');
  assert.equal(contextAt(state, 9_399), 'speaking');
  state = step(state, { type: 'vad', channel: 'you', speaking: true }, 9_400);
  assert.equal(contextAt(state, 9_400), 'speaking');

  // Long unbroken clause past 10s without any new VAD event stays speaking.
  assert.equal(contextAt(state, 20_500), 'speaking');

  // Breath #2 at t=21_000..22_200 (1200 ms < 1500 ms, past 8s asked window): stays speaking, no flicker.
  state = step(state, { type: 'vad', channel: 'you', speaking: false }, 21_000);
  assert.equal(contextAt(state, 21_000), 'speaking');
  assert.equal(contextAt(state, 21_600), 'speaking');
  assert.equal(contextAt(state, 22_199), 'speaking');
  state = step(state, { type: 'vad', channel: 'you', speaking: true }, 22_200);
  assert.equal(contextAt(state, 22_200), 'speaking');

  // Longer pause #3 at t=29_000..31_000 (2000 ms): holds speaking until 30_499, then listening at 30_500.
  state = step(state, { type: 'vad', channel: 'you', speaking: false }, 29_000);
  assert.equal(contextAt(state, 30_499), 'speaking');
  assert.equal(contextAt(state, 30_500), 'listening');
  state = step(state, { type: 'vad', channel: 'you', speaking: true }, 31_000);
  assert.equal(contextAt(state, 34_500), 'speaking');
  state = step(state, { type: 'vad', channel: 'you', speaking: false }, 35_000);

  // After finishing at 35_000: speaking holdover [35_000, 36_500), listening [36_500, 45_000), idle at 45_000.
  assert.equal(contextAt(state, 36_499), 'speaking');
  assert.equal(contextAt(state, 36_500), 'listening');
  assert.equal(contextAt(state, 44_999), 'listening');
  assert.equal(contextAt(state, 45_000), 'idle');
});

test('scenario: question transcribed without a question mark opens the exact 8 second asked window', () => {
  let state = createContext();
  state = step(state, { type: 'vad', channel: 'them', speaking: true }, 1_000);
  state = step(state, { type: 'vad', channel: 'them', speaking: false }, 2_500);
  state = step(
    state,
    { type: 'transcript', channel: 'them', text: 'can you walk me through your security architecture' },
    3_000
  );

  assert.equal(contextAt(state, 3_000), 'asked');
  assert.equal(contextAt(state, 10_999), 'asked');
  assert.equal(contextAt(state, 11_000), 'listening');
  assert.equal(contextAt(state, 12_999), 'listening');
  assert.equal(contextAt(state, 13_000), 'idle');
});

test('scenario: both people talking at once keeps speaking on top and disables holdover while them speaks', () => {
  let state = createContext();
  state = step(state, { type: 'vad', channel: 'them', speaking: true }, 1_000);
  assert.equal(contextAt(state, 1_500), 'listening');

  // User starts talking over the prospect.
  state = step(state, { type: 'vad', channel: 'you', speaking: true }, 2_000);
  assert.equal(contextAt(state, 2_000), 'speaking');
  assert.equal(contextAt(state, 5_000), 'speaking');

  // Even if a question transcript arrives during overlap, speaking still wins.
  state = step(
    state,
    { type: 'transcript', channel: 'them', text: 'Wait, do you support SSO?' },
    3_000
  );
  assert.equal(contextAt(state, 3_500), 'speaking');

  // Prospect stops while user keeps talking -> still speaking.
  state = step(state, { type: 'vad', channel: 'them', speaking: false }, 4_000);
  assert.equal(contextAt(state, 4_500), 'speaking');

  // Both overlap again, then user stops while prospect continues speaking -> holdover does NOT apply.
  state = step(state, { type: 'vad', channel: 'them', speaking: true }, 5_000);
  state = step(state, { type: 'vad', channel: 'you', speaking: false }, 6_000);
  assert.equal(contextAt(state, 6_000), 'asked');
  assert.equal(contextAt(state, 6_500), 'asked');
  // At 3_000 + 8_000 = 11_000 asked window ends; prospect is still talking -> listening.
  assert.equal(contextAt(state, 10_999), 'asked');
  assert.equal(contextAt(state, 11_000), 'listening');
  // Even >10s after the last event, prospect is still speaking -> still listening.
  assert.equal(contextAt(state, 25_000), 'listening');
});

test('scenario: prospect VAD starting cancels speaking holdover for good and new question refreshes asked', () => {
  let state = createContext();
  state = step(
    state,
    { type: 'transcript', channel: 'them', text: 'What is your uptime SLA?' },
    1_000
  );
  state = step(state, { type: 'vad', channel: 'you', speaking: true }, 2_000);
  assert.equal(contextAt(state, 4_000), 'speaking');

  // User pauses at 5_000: holdover is active [5_000, 6_500).
  state = step(state, { type: 'vad', channel: 'you', speaking: false }, 5_000);
  assert.equal(contextAt(state, 5_200), 'speaking');

  // Prospect starts speaking at 5_400: holdover is cancelled for good!
  state = step(state, { type: 'vad', channel: 'them', speaking: true }, 5_400);
  assert.equal(contextAt(state, 5_400), 'asked');

  // Even when prospect stops briefly at 5_700 (still < 5_000 + 1_500 = 6_500),
  // holdover must NOT come back!
  state = step(state, { type: 'vad', channel: 'them', speaking: false }, 5_700);
  assert.equal(contextAt(state, 5_800), 'asked');
  assert.notEqual(contextAt(state, 6_000), 'speaking');

  // Also test cancellation when no asked window is active (past 9_000).
  state = step(state, { type: 'vad', channel: 'you', speaking: true }, 10_000);
  state = step(state, { type: 'vad', channel: 'you', speaking: false }, 11_000);
  assert.equal(contextAt(state, 11_200), 'speaking');
  state = step(state, { type: 'vad', channel: 'them', speaking: true }, 11_300);
  assert.equal(contextAt(state, 11_300), 'listening');
  state = step(state, { type: 'vad', channel: 'them', speaking: false }, 11_600);
  // Still inside [11_000, 12_500), but cancelled for good -> listening, never speaking.
  assert.equal(contextAt(state, 11_800), 'listening');
  assert.equal(contextAt(state, 12_400), 'listening');

  // New question transcript refreshes the 8s asked window.
  state = step(
    state,
    { type: 'transcript', channel: 'them', text: 'How do you handle EU data residency?' },
    12_000
  );
  assert.equal(contextAt(state, 12_000), 'asked');
  assert.equal(contextAt(state, 19_999), 'asked');
  assert.equal(contextAt(state, 20_000), 'listening');
  assert.equal(contextAt(state, 21_999), 'listening');
  assert.equal(contextAt(state, 22_000), 'idle');
});

test('scenario: long silence returns to idle at +10000 ms while continuous speech never times out', () => {
  let state = createContext();
  // Prospect talks continuously for 18 seconds without another event.
  state = step(state, { type: 'vad', channel: 'them', speaking: true }, 1_000);
  assert.equal(contextAt(state, 19_000), 'listening');

  // Prospect stops at t=19_000: listening tail is [19_000, 29_000).
  state = step(state, { type: 'vad', channel: 'them', speaking: false }, 19_000);
  assert.equal(contextAt(state, 28_999), 'listening');
  assert.equal(contextAt(state, 29_000), 'idle');
  assert.equal(contextAt(state, 120_000), 'idle');

  // User speaks continuously for 20 seconds then silence.
  state = step(state, { type: 'vad', channel: 'you', speaking: true }, 125_000);
  assert.equal(contextAt(state, 145_000), 'speaking');
  state = step(state, { type: 'vad', channel: 'you', speaking: false }, 145_000);
  assert.equal(contextAt(state, 146_499), 'speaking');
  assert.equal(contextAt(state, 146_500), 'listening');
  assert.equal(contextAt(state, 154_999), 'listening');
  assert.equal(contextAt(state, 155_000), 'idle');
});

test('scenario: late transcript arriving after user began answering keeps speaking then transitions to asked after holdover', () => {
  let state = createContext();
  state = step(state, { type: 'vad', channel: 'them', speaking: true }, 1_000);
  state = step(state, { type: 'vad', channel: 'them', speaking: false }, 3_500);
  // User starts answering before STT finishes transcribing the prospect.
  state = step(state, { type: 'vad', channel: 'you', speaking: true }, 3_800);
  assert.equal(contextAt(state, 4_000), 'speaking');

  // Late transcript arrives at t=4_700 while user is already speaking.
  state = step(
    state,
    { type: 'transcript', channel: 'them', text: 'What makes Cue different from competitors' },
    4_700
  );
  assert.equal(contextAt(state, 4_700), 'speaking');
  assert.equal(contextAt(state, 6_000), 'speaking');

  // User stops speaking at 7_000: speaking holdover [7_000, 8_500), then asked [8_500, 12_700),
  // then listening [12_700, 17_000), then idle at 17_000.
  state = step(state, { type: 'vad', channel: 'you', speaking: false }, 7_000);
  assert.equal(contextAt(state, 7_500), 'speaking');
  assert.equal(contextAt(state, 8_499), 'speaking');
  assert.equal(contextAt(state, 8_500), 'asked');
  assert.equal(contextAt(state, 12_699), 'asked');
  assert.equal(contextAt(state, 12_700), 'listening');
  assert.equal(contextAt(state, 16_999), 'listening');
  assert.equal(contextAt(state, 17_000), 'idle');
});

test('scenario: small talk with no question never enters asked and you transcripts change nothing', () => {
  let state = createContext();
  state = step(state, { type: 'vad', channel: 'them', speaking: true }, 1_000);
  state = step(state, { type: 'vad', channel: 'them', speaking: false }, 3_000);
  state = step(
    state,
    { type: 'transcript', channel: 'them', text: 'Good morning, weather is great here today.' },
    3_200
  );
  assert.equal(contextAt(state, 3_200), 'listening');
  assert.equal(contextAt(state, 6_000), 'listening');

  // A transcript from you (even with a question mark!) must not change state or extend timers.
  const beforeYouTranscript = state;
  state = step(
    state,
    { type: 'transcript', channel: 'you', text: 'Did you get my calendar invite?' },
    10_000
  );
  for (const t of [10_000, 12_000, 13_199, 13_200, 18_000, 25_000]) {
    assert.equal(
      contextAt(state, t),
      contextAt(beforeYouTranscript, t),
      `you transcript altered contextAt at t=${t}`
    );
  }
  assert.notEqual(contextAt(state, 10_000), 'asked');
  // Listening expires at 3_200 + 10_000 = 13_200, NOT 10_000 + 10_000.
  assert.equal(contextAt(state, 13_199), 'listening');
  assert.equal(contextAt(state, 13_200), 'idle');
});

test('scenario: reset between calls clears active speech, holdover, asked window, and listening tail', () => {
  const call1 = runTimeline([
    [1_000, { type: 'vad', channel: 'them', speaking: true }],
    [1_800, { type: 'vad', channel: 'them', speaking: false }],
    [2_000, { type: 'transcript', channel: 'them', text: 'What is your annual price?' }],
    [2_500, { type: 'vad', channel: 'you', speaking: true }],
    [3_000, { type: 'vad', channel: 'you', speaking: false }],
  ]);
  assert.equal(contextAt(call1, 3_200), 'speaking');

  const cleared = step(call1, { type: 'reset' }, 3_500);
  assertOnlyTimestampsAndFlags(cleared);
  assert.deepStrictEqual(cleared, createContext(), 'reset state must equal a fresh createContext() state');
  assert.equal(contextAt(cleared, 3_500), 'idle');
  assert.equal(contextAt(cleared, 4_000), 'idle');
  // Previous call state was not mutated by reset.
  assert.equal(contextAt(call1, 3_500), 'speaking');

  // New call works cleanly from fresh idle state.
  let call2 = step(cleared, { type: 'vad', channel: 'them', speaking: true }, 10_000);
  assert.equal(contextAt(call2, 10_500), 'listening');
  call2 = step(call2, { type: 'vad', channel: 'them', speaking: false }, 12_000);
  assert.equal(contextAt(call2, 21_999), 'listening');
  assert.equal(contextAt(call2, 22_000), 'idle');
});

test('rule: updates never mutate previous state or event and retain only timestamps and speaking flags', () => {
  const secret = 'CONFIDENTIAL_PROSPECT_TEXT_9981?';
  let state = createContext();
  const events = [
    [1_000, { type: 'vad', channel: 'them', speaking: true }],
    [2_000, { type: 'transcript', channel: 'them', text: secret }],
    [2_500, { type: 'vad', channel: 'you', speaking: true }],
    [3_000, { type: 'transcript', channel: 'you', text: 'SECRET_USER_ANSWER_7712?' }],
    [4_000, { type: 'vad', channel: 'you', speaking: false }],
    [5_000, { type: 'reset' }],
  ];
  for (const [now, ev] of events) {
    state = step(state, ev, now);
    assertOnlyTimestampsAndFlags(state);
    const serialized = JSON.stringify(state);
    assert.ok(!serialized.includes('CONFIDENTIAL_PROSPECT_TEXT_9981'), 'state retained prospect transcript');
    assert.ok(!serialized.includes('SECRET_USER_ANSWER_7712'), 'state retained user transcript');
  }
});

test('rule: out-of-order timestamps never crash or stick', () => {
  let state = createContext();
  state = step(state, { type: 'vad', channel: 'them', speaking: true }, 10_000);
  state = step(
    state,
    { type: 'transcript', channel: 'them', text: 'How does deployment work?' },
    10_500
  );
  state = step(state, { type: 'vad', channel: 'them', speaking: false }, 11_000);

  // Out-of-order queries and updates must not throw and must return valid states.
  for (const backward of [9_000, 5_000, 0]) {
    assert.ok(VALID_STATES.has(contextAt(state, backward)));
  }

  state = step(state, { type: 'vad', channel: 'you', speaking: true }, 8_000);
  assert.equal(contextAt(state, 11_200), 'speaking');

  state = step(
    state,
    { type: 'transcript', channel: 'them', text: 'Can you share pricing?' },
    6_000
  );
  assert.equal(contextAt(state, 11_300), 'speaking');

  state = step(state, { type: 'vad', channel: 'you', speaking: false }, 9_500);
  assert.ok(VALID_STATES.has(contextAt(state, 9_500)));

  // Advancing past the highest timestamp seen + 10s must settle to idle (never stuck).
  assert.equal(contextAt(state, 21_500), 'idle');
  assert.equal(contextAt(state, 50_000), 'idle');

  // After out-of-order traffic, normal new events still work without sticking.
  state = step(state, { type: 'vad', channel: 'you', speaking: true }, 60_000);
  assert.equal(contextAt(state, 60_000), 'speaking');
  state = step(state, { type: 'vad', channel: 'you', speaking: false }, 61_000);
  assert.equal(contextAt(state, 62_499), 'speaking');
  assert.equal(contextAt(state, 62_500), 'listening');
  assert.equal(contextAt(state, 71_000), 'idle');
});

test('property: fixed-seed generated call timelines satisfy all APP.md context invariants and window edges', () => {
  const rng = makeRng(0xc0e_2026);
  const questionTexts = [
    'How does pricing scale?',
    'can you explain the security model',
    'does it run offline on Mac',
    'What is the latency?',
    'are there per seat minimums',
    'should we move the answer window',
    'where is data stored',
  ];
  const statementTexts = [
    'Thanks for sending that over',
    'We use Zoom for customer calls',
    'Our team has thirty reps',
    'however we can follow up Friday',
    'do not worry about that',
  ];

  for (let trial = 0; trial < 180; trial += 1) {
    const allowOutOfOrder = trial % 5 === 0;
    let state = createContext();
    let now = Math.floor(rng() * 5_000);
    let maxSeen = now;

    // Exact APP.md reference model (checked on monotonic trials).
    let refYou = false;
    let refThem = false;
    // Track holdover under both readings of you:false while them is already speaking.
    let refHoldStrict = null; // does not start holdover if them was already speaking
    let refHoldLoose = null;  // starts holdover on any you true->false, cleared on them:true
    let refAskedAt = null;
    let refLastActivity = null;

    const evalRef = (t, holdStart) => {
      if (refYou) return 'speaking';
      if (
        !refThem &&
        holdStart !== null &&
        t >= holdStart &&
        t < holdStart + SPEAKING_HOLD_MS
      ) {
        return 'speaking';
      }
      if (refAskedAt !== null && t >= refAskedAt && t < refAskedAt + ASKED_WINDOW_MS) {
        return 'asked';
      }
      if (
        refThem ||
        (refLastActivity !== null &&
          t >= refLastActivity &&
          t < refLastActivity + LISTENING_WINDOW_MS)
      ) {
        return 'listening';
      }
      return 'idle';
    };

    const length = 25 + Math.floor(rng() * 35);
    for (let i = 0; i < length; i += 1) {
      const r = rng();
      if (allowOutOfOrder && r < 0.12) {
        now = Math.max(0, now - Math.floor(rng() * 4_000));
      } else {
        const jump =
          rng() < 0.16
            ? 7_500 + Math.floor(rng() * 6_000)
            : rng() < 0.35
              ? Math.floor(rng() * 1_600)
              : Math.floor(rng() * 2_500);
        now += jump;
      }
      if (now > maxSeen) maxSeen = now;

      let ev;
      const kind = rng();
      if (kind < 0.06) {
        ev = { type: 'reset' };
      } else if (kind < 0.36) {
        ev = { type: 'vad', channel: 'you', speaking: rng() < 0.5 };
      } else if (kind < 0.66) {
        ev = { type: 'vad', channel: 'them', speaking: rng() < 0.5 };
      } else if (kind < 0.86) {
        const q = rng() < 0.5;
        const pool = q ? questionTexts : statementTexts;
        ev = {
          type: 'transcript',
          channel: 'them',
          text: pool[Math.floor(rng() * pool.length)],
        };
      } else {
        const pool = rng() < 0.5 ? questionTexts : statementTexts;
        ev = {
          type: 'transcript',
          channel: 'you',
          text: pool[Math.floor(rng() * pool.length)],
        };
      }

      const prevState = state;
      state = step(state, ev, now);
      assertOnlyTimestampsAndFlags(state);

      const cur = contextAt(state, now);
      assert.ok(VALID_STATES.has(cur), `trial ${trial} step ${i}: invalid state ${cur}`);

      // Rule: transcript from you never changes observable context.
      if (ev.type === 'transcript' && ev.channel === 'you') {
        for (const probe of [now, now + 100, now + 1_499, now + 1_500, now + 7_999, now + 8_000, now + 9_999, now + 10_000]) {
          assert.equal(
            contextAt(state, probe),
            contextAt(prevState, probe),
            `trial ${trial} step ${i}: you transcript changed contextAt(${probe})`
          );
        }
      }

      // Rule: reset immediately returns idle.
      if (ev.type === 'reset') {
        assert.equal(contextAt(state, now), 'idle');
      }

      if (!allowOutOfOrder) {
        if (ev.type === 'reset') {
          refYou = false;
          refThem = false;
          refHoldStrict = null;
          refHoldLoose = null;
          refAskedAt = null;
          refLastActivity = null;
        } else if (ev.type === 'vad') {
          if (ev.channel === 'you') {
            if (ev.speaking) {
              refYou = true;
              refHoldStrict = null;
              refHoldLoose = null;
            } else {
              if (refYou) {
                refHoldStrict = refThem ? null : now;
                refHoldLoose = now;
              }
              refYou = false;
            }
          } else if (ev.channel === 'them') {
            if (ev.speaking) {
              refThem = true;
              // Holdover is cancelled for good when them VAD starts.
              refHoldStrict = null;
              refHoldLoose = null;
            } else {
              refThem = false;
            }
          }
          refLastActivity = now;
        } else if (ev.type === 'transcript' && ev.channel === 'them') {
          // Any transcript from them counts as activity.
          refLastActivity = now;
          if (isQuestion(ev.text)) {
            refAskedAt = now;
          }
        }

        // Collect probe times: now plus exact window edges relative to current state.
        const probes = new Set([now]);
        if (refHoldStrict !== null) {
          probes.add(refHoldStrict);
          probes.add(refHoldStrict + SPEAKING_HOLD_MS - 1);
          probes.add(refHoldStrict + SPEAKING_HOLD_MS);
        }
        if (refAskedAt !== null) {
          probes.add(refAskedAt);
          probes.add(refAskedAt + ASKED_WINDOW_MS - 1);
          probes.add(refAskedAt + ASKED_WINDOW_MS);
        }
        if (refLastActivity !== null) {
          probes.add(refLastActivity);
          probes.add(refLastActivity + LISTENING_WINDOW_MS - 1);
          probes.add(refLastActivity + LISTENING_WINDOW_MS);
        }
        if (refYou) {
          probes.add(now + 15_000);
        }

        for (const t of probes) {
          if (t < now) continue;
          const actual = contextAt(state, t);
          const expStrict = evalRef(t, refHoldStrict);
          const expLoose = evalRef(t, refHoldLoose);
          if (expStrict === expLoose) {
            assert.equal(
              actual,
              expStrict,
              `trial ${trial} step ${i} probe t=${t} (now=${now}): got ${actual}, expected ${expStrict}`
            );
          } else {
            assert.ok(
              actual === expStrict || actual === expLoose,
              `trial ${trial} step ${i} probe t=${t} (now=${now}): got ${actual}, expected ${expStrict} or ${expLoose}`
            );
          }
        }
      }
    }

    // Rule: everything ends in idle at +10_000 ms once both channels stop speaking.
    const endT = maxSeen + 100;
    state = step(state, { type: 'vad', channel: 'you', speaking: false }, endT);
    state = step(state, { type: 'vad', channel: 'them', speaking: false }, endT);
    assert.equal(
      contextAt(state, endT + LISTENING_WINDOW_MS),
      'idle',
      `trial ${trial}: failed to end in idle at +10000 ms`
    );
  }
});

test('isQuestion: mid-text question marks, all helper verbs and all 18 listed subjects, mixed case, start-only openings, and non-text inputs', () => {
  // Question mark in the middle of a text counts as a question.
  for (const text of [
    'Wait? I thought we agreed on Monday.',
    'Fifty seats? That fits our budget.',
    'Really? Let us check the latency numbers.',
    'Sounds good? Great, we will send the deck.',
  ]) {
    assert.equal(isQuestion(text), true, `expected mid-text question mark match: "${text}"`);
  }

  // Every documented helper verb (14) and every documented subject (18) at least once,
  // including mixed case on both verb and subject.
  const allHelperVerbsAndSubjects = [
    // Covers all 14 helper verbs: can, could, would, will, should, do, does, did, are, is, was, were, have, has
    // Covers all 18 subjects: you, your, it, its, there, this, that, these, those, the, we, our, they, I, he, she, any, anyone
    'CaN YoU share the timeline',
    'CoUlD YoUr team join Friday',
    'WoUlD It run without a GPU',
    'WiLl ItS footprint stay under 4 MB',
    'ShOuLd ThErE be a separate preview window',
    'Do ThIs and the extension ship together',
    'DoEs ThAt work with Google Meet',
    'DiD ThEsE settings sync automatically',
    'ArE ThOsE frames kept in memory only',
    'Is ThE virtual camera signed on macOS',
    'WaS We supposed to test Windows 11 too',
    'WeRe OuR notes captured locally',
    'HaVe ThEy approved the security review',
    'HaS I missed any setup step',
    'Can I enable eye contact mid call',
    'Did He check the lighting advice',
    'Will She present the pricing slide',
    'Are Any video frames written to disk',
    'Could Anyone else use this profile',
    // Mixed-case question words at start.
    'WhO owns the security review',
    'WhAt is the p95 latency',
    'WhErE does inference run',
    'WhEn does the contract renew',
    'WhY is the feature off by default',
    'HoW do we install the camera extension',
    'WhIcH plan covers fifty reps',
  ];
  for (const text of allHelperVerbsAndSubjects) {
    assert.equal(isQuestion(text), true, `expected question opening match: "${text}"`);
  }

  // Openings that are NOT at the start of the text must NOT count as questions (when no "?").
  const midSentenceOpenings = [
    'I know who handles enterprise onboarding',
    'Please tell me what the latency budget is',
    'We checked where customer data lives',
    'Let us decide when to start the pilot',
    'That explains why local inference matters',
    'Here is how the virtual camera connects',
    'You can pick which tier fits your team',
    'Actually can you send that over next week',
    'Well could your team review the notes',
    'Okay is there a separate preview window',
    'Sure does it run locally on Apple silicon',
    'Right will she join the follow up call',
    'Honestly have they seen the updated pricing',
    'Look should anyone else be on the invite',
    'Note do we need anything else before launch',
  ];
  for (const text of midSentenceOpenings) {
    assert.equal(isQuestion(text), false, `opening not at start must not match: "${text}"`);
  }

  // Word-boundary traps for the extended subject list.
  for (const text of [
    'is yourname already registered',
    'can anyoneelse join the room',
    'does itself sound right here',
    'are anything else needed',
    'will themeeting start at noon',
    'did ourteam finish early',
  ]) {
    assert.equal(isQuestion(text), false, `subject prefix trap must not match: "${text}"`);
  }

  // Non-text inputs (numbers, null, undefined, objects, arrays, booleans, functions) return false.
  const nonTextValues = [
    0,
    1,
    42,
    -5.5,
    NaN,
    Infinity,
    null,
    undefined,
    {},
    { text: 'How does it work?' },
    { toString() { return 'Can you help?'; } },
    ['What is the price?'],
    true,
    false,
    () => 'Why?',
  ];
  for (const val of nonTextValues) {
    assert.equal(isQuestion(val), false, `non-text value (${typeof val}) must return false`);
  }
});

test('rule: unknown event types/channels leave state unchanged, non-boolean speaking coerces to real booleans, and fresh/reset states hold strict booleans and numbers', () => {
  // Fresh state holds only real booleans and non-NaN numbers.
  const fresh = createContext();
  assertOnlyTimestampsAndFlags(fresh);

  // Unknown events on fresh state leave it strictly identical.
  for (const badEvent of [
    { type: 'unknown' },
    { type: 'heartbeat', channel: 'you', speaking: true },
    { type: 'vad', channel: 'other', speaking: true },
    { type: 'transcript', channel: 'system', text: 'Can you hear me?' },
  ]) {
    const next = step(fresh, badEvent, 1_000);
    assert.deepStrictEqual(next, fresh, `unknown event ${JSON.stringify(badEvent)} mutated fresh state`);
    assert.equal(contextAt(next, 1_000), 'idle');
  }

  // Build a rich active state with asked window, speaking holdover, and listening tail.
  const active = runTimeline([
    [2_000, { type: 'transcript', channel: 'them', text: 'How does pricing scale?' }],
    [3_000, { type: 'vad', channel: 'you', speaking: true }],
    [4_000, { type: 'vad', channel: 'you', speaking: false }],
  ]);
  assertOnlyTimestampsAndFlags(active);

  // Every event of another type or channel leaves active state strictly identical
  // (including not refreshing activity timestamps).
  const ignoredEvents = [
    { type: 'ping' },
    { type: 'status', channel: 'you', speaking: true },
    { type: 'context', state: 'speaking' },
    { type: '' },
    {},
    { type: 'vad', channel: 'other', speaking: true },
    { type: 'vad', channel: 'all', speaking: false },
    { type: 'vad', channel: '', speaking: true },
    { type: 'vad', speaking: true },
    { type: 'transcript', channel: 'other', text: 'What is the SLA?' },
    { type: 'transcript', channel: 'bot', text: 'Can we start now?' },
    { type: 'transcript', text: 'Where is data stored?' },
  ];
  for (const ev of ignoredEvents) {
    const next = step(active, ev, 9_000);
    assertOnlyTimestampsAndFlags(next);
    assert.deepStrictEqual(next, active, `ignored event ${JSON.stringify(ev)} changed state`);
    for (const probe of [4_000, 5_499, 5_500, 9_999, 10_000, 13_999, 14_000, 18_000]) {
      assert.equal(
        contextAt(next, probe),
        contextAt(active, probe),
        `ignored event ${JSON.stringify(ev)} changed contextAt(${probe})`
      );
    }
  }

  // Truthy and falsy non-boolean values for speaking still store real booleans identical to true/false.
  const base = createContext();
  const youTrueRef = step(base, { type: 'vad', channel: 'you', speaking: true }, 5_000);
  for (const truthy of [1, 'yes', {}, ['on']]) {
    const coerced = step(base, { type: 'vad', channel: 'you', speaking: truthy }, 5_000);
    assertOnlyTimestampsAndFlags(coerced);
    assert.deepStrictEqual(
      coerced,
      youTrueRef,
      `truthy you speaking (${JSON.stringify(truthy)}) did not produce real boolean state`
    );
    assert.equal(contextAt(coerced, 5_000), 'speaking');
  }

  const youFalseRef = step(youTrueRef, { type: 'vad', channel: 'you', speaking: false }, 6_000);
  for (const falsy of [0, '', null, undefined]) {
    const coerced = step(youTrueRef, { type: 'vad', channel: 'you', speaking: falsy }, 6_000);
    assertOnlyTimestampsAndFlags(coerced);
    assert.deepStrictEqual(
      coerced,
      youFalseRef,
      `falsy you speaking (${String(falsy)}) did not produce real boolean state`
    );
    assert.equal(contextAt(coerced, 7_499), 'speaking');
    assert.equal(contextAt(coerced, 7_500), 'listening');
  }

  const themTrueRef = step(youFalseRef, { type: 'vad', channel: 'them', speaking: true }, 6_200);
  for (const truthy of [1, 'speaking', { active: true }]) {
    const coerced = step(youFalseRef, { type: 'vad', channel: 'them', speaking: truthy }, 6_200);
    assertOnlyTimestampsAndFlags(coerced);
    assert.deepStrictEqual(
      coerced,
      themTrueRef,
      `truthy them speaking (${JSON.stringify(truthy)}) did not produce real boolean state`
    );
    assert.equal(contextAt(coerced, 6_200), 'listening');
  }

  // Reset from active state yields only real booleans/non-NaN numbers and equals a fresh state exactly.
  const resetState = step(active, { type: 'reset' }, 9_500);
  assertOnlyTimestampsAndFlags(resetState);
  assert.deepStrictEqual(resetState, createContext(), 'reset must give exactly a fresh state');
});

test('window edges at fractional times (0.5 ms and fractional probes)', () => {
  // 1. Question at t = 0.5: asked on [0.5, 8000.5), listening on [8000.5, 10000.5), idle at 10000.5.
  {
    let state = createContext();
    state = step(
      state,
      { type: 'transcript', channel: 'them', text: 'Can you walk me through pricing?' },
      0.5
    );
    assert.equal(contextAt(state, 0.49), 'idle');
    assert.equal(contextAt(state, 0.5), 'asked');
    assert.equal(contextAt(state, 7_999.5), 'asked');
    assert.equal(contextAt(state, 8_000.0), 'asked');
    assert.equal(contextAt(state, 8_000.49), 'asked');
    assert.equal(contextAt(state, 8_000.5), 'listening');
    assert.equal(contextAt(state, 9_999.5), 'listening');
    assert.equal(contextAt(state, 10_000.0), 'listening');
    assert.equal(contextAt(state, 10_000.49), 'listening');
    assert.equal(contextAt(state, 10_000.5), 'idle');
  }

  // 2. Speaking holdover ending at t = 0.5: speaking on [0.5, 1500.5), listening on [1500.5, 10000.5), idle at 10000.5.
  {
    let state = createContext();
    state = step(state, { type: 'vad', channel: 'you', speaking: true }, 0.0);
    state = step(state, { type: 'vad', channel: 'you', speaking: false }, 0.5);
    assert.equal(contextAt(state, 0.5), 'speaking');
    assert.equal(contextAt(state, 1_499.5), 'speaking');
    assert.equal(contextAt(state, 1_500.0), 'speaking');
    assert.equal(contextAt(state, 1_500.49), 'speaking');
    assert.equal(contextAt(state, 1_500.5), 'listening');
    assert.equal(contextAt(state, 10_000.49), 'listening');
    assert.equal(contextAt(state, 10_000.5), 'idle');
  }

  // 3. Non-question them transcript at t = 10.25: listening on [10.25, 10010.25), idle at 10010.25.
  {
    let state = createContext();
    state = step(
      state,
      { type: 'transcript', channel: 'them', text: 'We have fifty reps on Zoom.' },
      10.25
    );
    assert.equal(contextAt(state, 10.24), 'idle');
    assert.equal(contextAt(state, 10.25), 'listening');
    assert.equal(contextAt(state, 10_010.0), 'listening');
    assert.equal(contextAt(state, 10_010.24), 'listening');
    assert.equal(contextAt(state, 10_010.25), 'idle');
  }

  // 4. Integer timestamps probed at fractional times just before exact end.
  {
    let state = createContext();
    state = step(state, { type: 'transcript', channel: 'them', text: 'Why local inference?' }, 1_000);
    state = step(state, { type: 'vad', channel: 'you', speaking: true }, 1_000);
    state = step(state, { type: 'vad', channel: 'you', speaking: false }, 1_000);
    assert.equal(contextAt(state, 2_499.5), 'speaking');
    assert.equal(contextAt(state, 2_500.0), 'asked');
    assert.equal(contextAt(state, 8_999.5), 'asked');
    assert.equal(contextAt(state, 9_000.0), 'listening');
    assert.equal(contextAt(state, 10_999.5), 'listening');
    assert.equal(contextAt(state, 11_000.0), 'idle');
  }
});
