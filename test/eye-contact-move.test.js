'use strict';
// EC-39, the move suggestion. Written from the rule text, through the public surface only.
// The class takes no clock, so every wait here is real.
const test = require('node:test');
const assert = require('node:assert');
const { session, sleep, until, status, AWAY } = require('./eye-contact-standin');

const speak = (app) => { app.setReading(true); app.callEvent({ type: 'vad', channel: 'you', speaking: true }); };
const move = (s) => s.app.view.suggestMove;

// Away lines every `every` ms for `ms`, starting now. Returns the times written.
async function away(s, ms, every = 300, line = AWAY()) {
  const times = [await s.say(line, 0)];
  while (times.at(-1) - times[0] < ms) {
    await sleep(every);
    times.push(await s.say(line, 0));
  }
  await sleep(40);
  return times;
}

async function ready(t) {
  const s = await (await session(t)).running();
  speak(s.app);
  return s;
}

async function shown(t) {
  const s = await ready(t);
  await away(s, 1650);
  assert.strictEqual(move(s), true, 'shown after 1650 ms of away lines');
  return s;
}

const JOURNEYS = { concurrency: 8 };

test('EC-39 journeys', JOURNEYS, async (t) => {
  const all = [];
  const journey = (name, fn) => all.push(t.test(name, fn));

  journey('not before 1500 ms, then at the next away line', async (t) => {
    const s = await ready(t);
    await away(s, 1300, 260);
    assert.strictEqual(move(s), false, 'too early');
    await sleep(300);
    await s.say(AWAY());
    assert.strictEqual(move(s), true);
  });

  journey('appears only at a line, not by time alone', async (t) => {
    const s = await ready(t);
    await away(s, 900);
    await sleep(1200);
    assert.strictEqual(move(s), false);
  });

  journey('a gap over 1200 ms starts the spell again at the later line', async (t) => {
    const s = await ready(t);
    await away(s, 900);
    await sleep(1350);
    await away(s, 1300, 260);
    assert.strictEqual(move(s), false, '1300 ms into the second spell');
    await sleep(300);
    await s.say(AWAY());
    assert.strictEqual(move(s), true);
  });

  journey('gaps just under 1200 ms keep the spell', async (t) => {
    const s = await ready(t);
    await s.say(AWAY(), 1080);
    await s.say(AWAY(), 1080);
    assert.strictEqual(move(s), false);
    await s.say(AWAY());
    assert.strictEqual(move(s), true);
  });

  journey('a gap does not take back a suggestion', async (t) => {
    const s = await shown(t);
    await sleep(1500);
    assert.strictEqual(move(s), true);
    await s.say(AWAY());
    assert.strictEqual(move(s), true);
  });

  for (const [name, gaze, is] of [
    ['hypot exactly 12 on one axis is not away', [12, 0], false],
    ['hypot exactly 12, other axis, negative', [0, -12], false],
    ['hypot just over 12 is away', [0, 12.001], true],
    ['hypot just over 12 with both angles under 12', [-8.5, -8.5], true],
    ['hypot just under 12', [8.48, 8.48], false],
  ]) {
    journey(name, async (t) => {
      const s = await ready(t);
      await away(s, 1700, 300, status({ gaze }));
      assert.strictEqual(move(s), is);
    });
  }

  const enders = {
    'a near line': JSON.stringify(status()),
    'a known advice': JSON.stringify(status({ advice: 'too_dark', gaze: [9, 9] })),
    'one gaze number': JSON.stringify(status({ gaze: [40] })),
    'three gaze numbers': JSON.stringify(status({ gaze: [40, 40, 40] })),
    'a null gaze number': JSON.stringify(status({ gaze: [null, 40] })),
    'a text gaze number': JSON.stringify(status({ gaze: ['40', 40] })),
    'an infinite gaze number': '{"ev":"status","advice":"ok","gaze":[1e999,0]}',
    'no gaze': JSON.stringify({ ev: 'status', advice: 'ok' }),
  };
  for (const [name, line] of Object.entries(enders)) {
    journey(`the spell ends at ${name}`, async (t) => {
      const s = await ready(t);
      await away(s, 900);
      await s.raw(line + '\n');
      await away(s, 900);
      assert.strictEqual(move(s), false, 'the two halves must not add up');
    });
    journey(`a shown suggestion goes at ${name}`, async (t) => {
      const s = await shown(t);
      await s.raw(line + '\n');
      await sleep(40);
      assert.strictEqual(move(s), false);
    });
  }

  journey('an advice nobody knows does not end the spell', async (t) => {
    const s = await ready(t);
    await away(s, 900);
    await s.say(status({ advice: 'sunspots' }));
    await away(s, 600);
    assert.strictEqual(move(s), true);
  });

  journey('no away line without reading', async (t) => {
    const s = await (await session(t)).running();
    s.app.callEvent({ type: 'vad', channel: 'you', speaking: true });
    await away(s, 1800);
    assert.strictEqual(move(s), false);
    s.app.setReading(true);
    await away(s, 900);
    assert.strictEqual(move(s), false, 'time before reading was on does not count');
  });

  journey('no away line while nobody asked or speaks, and that time does not count', async (t) => {
    const s = await (await session(t)).running();
    s.app.setReading(true);
    await away(s, 1800);
    assert.strictEqual(move(s), false);
    s.app.callEvent({ type: 'vad', channel: 'you', speaking: true });
    await away(s, 900);
    assert.strictEqual(move(s), false);
  });

  journey('a question from them counts as asked', async (t) => {
    const s = await (await session(t)).running();
    s.app.setReading(true);
    s.app.callEvent({ type: 'transcript', channel: 'them', text: 'How does it work?' });
    await away(s, 1650);
    assert.strictEqual(move(s), true);
  });

  journey('dismiss: gone at once, stays through the spell and through a gap', async (t) => {
    const s = await shown(t);
    s.app.dismissSuggestion();
    assert.strictEqual(move(s), false);
    assert.strictEqual(s.published.at(-1).view.suggestMove, false, 'published');
    await away(s, 1700);
    assert.strictEqual(move(s), false, 'same spell');
    await sleep(1400);
    await away(s, 1700);
    assert.strictEqual(move(s), false, 'a new spell after a gap does not undo it');
    await s.say(status());
    await away(s, 1300, 260);
    assert.strictEqual(move(s), false, 'after the end it needs 1500 ms again');
    await sleep(300);
    await s.say(AWAY());
    assert.strictEqual(move(s), true);
  });

  journey('dismiss before anything is shown also holds', async (t) => {
    const s = await ready(t);
    await away(s, 600);
    s.app.dismissSuggestion();
    await away(s, 1500);
    assert.strictEqual(move(s), false);
  });

  journey('an unknown advice does not undo a dismissal', async (t) => {
    const s = await shown(t);
    s.app.dismissSuggestion();
    await s.say(status({ advice: 'sunspots' }));
    await away(s, 1700);
    assert.strictEqual(move(s), false);
  });

  // Each clearing event: the suggestion goes, the spell and a dismissal are forgotten.
  const clears = {
    'reading off': {
      go: (s) => s.app.setReading(false),
      back: (s) => s.app.setReading(true),
    },
    'the conversation going idle': {
      go: (s) => s.app.callEvent({ type: 'reset' }),
      back: (s) => speak(s.app),
    },
    'the waiting status': {
      go: (s) => s.say({ ev: 'status', state: 'waiting' }),
      back: (s) => s.say(status()),
    },
    'the viewer_unknown status': {
      go: (s) => s.say({ ev: 'status', state: 'viewer_unknown' }),
      back: (s) => s.say(status()),
    },
    'switching off and on inside the fade': {
      go: (s) => s.off(),
      back: (s) => s.on(),
    },
    'switching off and on again later': {
      go: async (s) => { s.off(); await until(() => s.app.view.phase === 'off', 'off'); await sleep(400); },
      back: async (s) => { await s.running(); speak(s.app); },
    },
    'the engine exiting': {
      go: async (s) => { s.exit(); await sleep(150); },
      back: async (s) => { await s.started(2); await s.say(status()); },
    },
  };
  for (const [name, { go, back }] of Object.entries(clears)) {
    journey(`${name} takes the suggestion away and forgets the spell`, async (t) => {
      const s = await shown(t);
      await go(s);
      assert.strictEqual(move(s), false, 'gone');
      await back(s);
      await away(s, 900);
      assert.strictEqual(move(s), false, 'the old spell is forgotten');
    });
    journey(`${name} forgets a dismissal`, async (t) => {
      const s = await shown(t);
      s.app.dismissSuggestion();
      await go(s);
      await back(s);
      await away(s, 1700);
      assert.strictEqual(move(s), true);
    });
  }

  journey('stop takes the suggestion away', async (t) => {
    const s = await shown(t);
    await s.app.stop();
    assert.strictEqual(move(s), false);
  });

  journey('an engine that reports an error and dies takes the suggestion away', async (t) => {
    const s = await shown(t);
    await s.say({ ev: 'error', code: 'boom', message: 'x' });
    s.exit();
    await sleep(150);
    assert.strictEqual(move(s), false);
  });

  journey('the virtual camera becoming unavailable takes the suggestion away', async (t) => {
    const s = await shown(t);
    await s.say({ ev: 'error', code: 'virtual_unavailable', message: 'x', reason: 'busy' }, 150);
    assert.strictEqual(move(s), false);
  });

  journey('status lines change nothing while the fade runs', async (t) => {
    const s = await shown(t);
    s.off();
    const before = structuredClone(s.app.view);
    for (const line of [AWAY(), status({ advice: 'too_dark' }), { ev: 'status', state: 'waiting' }]) {
      await s.raw(JSON.stringify(line) + '\n').catch(() => {});
    }
    await sleep(40);
    assert.deepStrictEqual(s.app.view, before);
  });

  journey('publish is only called when a published value changes', async (t) => {
    const s = await shown(t);
    s.app.setReading(true);
    speak(s.app);
    await away(s, 900);
    s.app.dismissSuggestion();
    s.app.dismissSuggestion();
    await away(s, 600);
    await s.say(status());
    await s.say(status());
    s.app.setReading(false);
    s.app.setReading(false);
    s.app.dismissSuggestion();
    s.on();
    await sleep(100);
    s.published.slice(1).forEach((p, i) => assert.notDeepStrictEqual(p.view, s.published[i].view, `publish ${i + 1} repeats the one before`));
  });

  await Promise.all(all);
});

// ---- generated input ----

const SEED = 39_20261231;
const CASES = Number(process.env.EC39_CASES || 64);
const STEPS = 20;
const SKEW = 90; // a case stops being judged when real timing is this close to a limit

function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), a | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const BAD_GAZES = [[12, 0], [0, 0], [40], [null, 40], ['40', 40], [40, 40, 40]];

function generate(next) {
  const pick = (list) => list[Math.floor(next() * list.length)];
  let quiet = 0;
  return Array.from({ length: STEPS }, () => {
    const wait = pick([100, 250, 400, 550, 550, 700, 700, 1000, 1400]);
    const r = next();
    quiet += wait;
    // The engine must not look stalled: never more than about 2 s without a status line.
    if (r < 0.74 || quiet > 1800) {
      quiet = 0;
      if (r < 0.04 && wait < 1000) return { wait, op: 'line', line: status({ gaze: pick(BAD_GAZES) }) };
      if (r < 0.06) return { wait, op: 'line', line: status({ advice: pick(['too_dark', 'no_face']), gaze: [9, 9] }) };
      if (r < 0.09) return { wait, op: 'line', line: status({ advice: 'sunspots', gaze: pick([[9, 9], [0, 0]]) }) };
      if (r < 0.1) return { wait, op: 'line', line: { ev: 'status', state: pick(['waiting', 'viewer_unknown']) } };
      return { wait, op: 'line', line: status({ gaze: pick([[9, 9], [-9, 9], [0, 13], [30, 0]]) }) };
    }
    if (r < 0.86) return { wait, op: 'dismiss' };
    return { wait, op: pick(['readOff', 'readOn', 'readOn', 'idle', 'speak', 'speak']) };
  });
}

// The rule as a model.
function model() {
  const m = { reading: true, talking: true, first: null, last: null, dismissed: false, move: false };
  m.clear = () => { m.first = m.last = null; m.dismissed = false; m.move = false; };
  // Returns false if the time is too close to a limit to be judged.
  m.line = (line, t, seen) => {
    if (line.state) { m.clear(); return true; }
    if (!['ok', 'too_dark', 'no_face'].includes(line.advice)) return true;
    const g = line.gaze;
    const isAway = m.reading && m.talking && line.advice === 'ok' && g.length === 2
      && g.every(Number.isFinite) && Math.hypot(g[0], g[1]) > 12;
    if (!isAway) { if (m.dismissed) seen.ended++; m.clear(); return true; }
    if (m.last !== null && Math.abs(t - m.last - 1200) < SKEW) return false;
    if (m.last === null || t - m.last > 1200) {
      if (m.last !== null) { seen.gap++; if (m.move) seen.keptOverGap++; }
      m.first = t;
    }
    m.last = t;
    if (Math.abs(t - m.first - 1500) < SKEW) return false;
    if (t - m.first >= 1500) {
      if (m.dismissed) seen.held++;
      else { if (!m.move) seen.shown++; m.move = true; }
    }
    return true;
  };
  return m;
}

async function run(t, steps, seen) {
  const s = await ready(t);
  const m = model();
  const history = [];
  for (const step of steps) {
    await sleep(step.wait);
    history.push(step);
    if (step.op === 'line') {
      const t0 = await s.say(step.line, 0);
      if (!m.line(step.line, t0, seen)) { seen.unjudged++; return; }
      if (step.line.state) { await sleep(30); await s.say(status({ advice: 'sunspots' }), 0); }
    } else if (step.op === 'dismiss') {
      s.app.dismissSuggestion();
      m.dismissed = true;
      m.move = false;
    } else if (step.op === 'readOff') {
      s.app.setReading(false);
      m.reading = false;
      m.clear();
    } else if (step.op === 'readOn') {
      s.app.setReading(true);
      m.reading = true;
    } else if (step.op === 'idle') {
      s.app.callEvent({ type: 'reset' });
      m.talking = false;
      m.clear();
    } else {
      s.app.callEvent({ type: 'vad', channel: 'you', speaking: true });
      m.talking = true;
    }
    await sleep(35);
    seen.checks++;
    assert.strictEqual(move(s), m.move, `seed ${SEED}, after ${JSON.stringify(history)}`);
  }
}

test(`EC-39 generated journeys, seed ${SEED}`, { concurrency: 8 }, async (t) => {
  const next = random(SEED);
  const seen = { checks: 0, shown: 0, held: 0, gap: 0, keptOverGap: 0, ended: 0, unjudged: 0 };
  const cases = Array.from({ length: CASES }, () => generate(next));
  await Promise.all(cases.map((steps, i) => t.test(`case ${i}`, (t) => run(t, steps, seen))));
  t.diagnostic(JSON.stringify(seen));
  if (CASES >= 64) {
    for (const [what, least] of Object.entries({ checks: 500, shown: 25, held: 10, gap: 20, keptOverGap: 5, ended: 5 })) {
      assert.ok(seen[what] >= least, `too little of ${what}: ${JSON.stringify(seen)}`);
    }
    assert.ok(seen.unjudged <= CASES / 2, `too many cases unjudged: ${JSON.stringify(seen)}`);
  }
});
