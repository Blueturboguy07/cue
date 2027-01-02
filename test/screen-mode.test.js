// Screen mode (report faf240dd): cue for what is on the screen, with no meeting. The answer comes first and the steps
// below it, cue does not listen and does not ask for the microphone, and three questions wait under an answer.
// The size and the switch itself are in test/panel-size.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const vm = require('node:vm');
const { readSource, fnFrom } = require('./source-text');
const { createLLM } = require('../src/llm');
const { giveUpTimer } = require('../src/give-up');
const { buildInterviewContext, detectCategory } = require('../src/interview-context');
const prompts = require('../src/prompts');

const main = readSource('main.js');
const between = (from, to) => main.slice(main.indexOf(from), main.indexOf(to, main.indexOf(from)));
const plain = (v) => JSON.parse(JSON.stringify(v));

// A stand-in for the model that obeys its rules: with the rule "First the answer" the answer comes first, else the
// steps do, as most models write by themselves.
const STEPS = ['1. The rule is F = m · a.', '2. 2 kg times 3 m/s² is 6 N.'];
async function model(t) {
  const asked = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      const request = JSON.parse(body);
      asked.push(request);
      const system = request.messages.find((m) => m.role === 'system').content;
      const rule = system.indexOf('First the answer'), steps = system.indexOf('the steps that lead to the answer');
      const reply = /Give one hint/.test(system) ? 'Which rule joins force and mass?'
        : rule > -1 && steps > rule ? ['**C. 6 N**', '', ...STEPS].join('\n') : [...STEPS, '', 'The answer is C.'].join('\n');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const piece of reply.match(/[\s\S]{1,7}/g)) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  return { asked, url: `http://127.0.0.1:${server.address().port}/v1` };
}

// runFeature of main.js with the real request code of src/llm.js.
async function cue(t, { panelMode = 'screen', noPicture = false } = {}) {
  const { asked, url } = await model(t);
  const settings = { panelMode, provider: 'custom', baseUrl: url, apiKeys: { custom: 'k' }, models: { custom: { fast: 'm-fast', smart: 'm-smart' } }, smart: false, publik: {}, resumeText: '' };
  const sent = [], kept = [];
  let pictures = 0;
  const ctx = vm.createContext({
    MODES: prompts.MODES, SCREEN_MODES: prompts.SCREEN_MODES, createLLM, giveUpTimer, buildInterviewContext, detectCategory, console: { log() {} }, process, Date,
    state: { busy: false, capturing: false }, store: { getSettings: () => settings }, panelMode: () => settings.panelMode, sttDisabled: false,
    transcript: [{ channel: 'them', text: 'Tell me about your last job.' }], send: (c, d) => sent.push([c, d]),
    captureScreenshot: async () => { if (noPicture) return null; pictures++; return `data:image/png;base64,${Buffer.from(`picture ${pictures}`).toString('base64')}`; },
    meetingMemory: { memoryBlock: () => 'Previous meetings: the plan of Monday', onAnswer: (a) => kept.push(a) },
    publik: { PUBLIK_PROVIDER: 'publik' }, publikBuild: {}, recordEvent: () => {}, clearOwnKeyFailed: () => {}, publikHandleErrorAction: () => {},
    STREAM_INACTIVITY_MS: 5000, THINKING_PING_MS: 5000,
  });
  const head = main.includes('let screenTurn = null;') ? 'let screenTurn = null;' : 'async function runFeature(';
  const run = vm.runInContext(`${between(head, '// -------- IPC --------')}; runFeature`, ctx);
  const words = () => { const from = sent.map(([c]) => c).lastIndexOf('llm:start'); return sent.slice(from).filter(([c]) => c === 'llm:token').map(([, d]) => d.text).join(''); };
  return { run, asked, settings, sent, kept, words, pictures: () => pictures };
}
const userPart = (request, type) => request.messages.find((m) => m.role === 'user').content.find((p) => p.type === type);
const textOf = (request) => userPart(request, 'text').text;
const pictureOf = (request) => Buffer.from(userPart(request, 'image_url').image_url.url.split(',')[1], 'base64').toString();

test('the answer comes first and the steps below it, for a question on the screen, a typed one and each shortcut', async (t) => {
  const c = await cue(t);
  for (const [mode, text] of [['assist', ''], ['ask', 'What is the force?'], ['say', '']]) {
    await c.run(mode, text);
    assert.match(c.words(), /^\*\*C\. 6 N\*\*\n\n1\. [^\n]+\n2\. /, mode);
  }
  // Nothing of a meeting goes to the model.
  for (const request of c.asked) assert.doesNotMatch(JSON.stringify(request), /interview|last job|Previous meetings|first person/i);
  assert.match(textOf(c.asked[1]), /Question: What is the force\?/);
  // A coding problem: the code first.
  const code = prompts.SCREEN_MODES.leetcode.buildSystem(null, 'Use bullets.');
  assert.ok(code.indexOf('solution in a fenced code block') < code.indexOf('the approach'));
  assert.doesNotMatch(code, /Use bullets/, 'code answers stay strict, as in meeting mode');
  assert.match(prompts.SCREEN_MODES.ask.buildSystem(null, 'Use bullets.'), /Use bullets/, 'the rules of the person count here too');
});

test('meeting mode asks as before', async (t) => {
  const c = await cue(t, { panelMode: 'meeting' });
  await c.run('assist', '');
  await c.run('hint', '');
  assert.equal(c.asked.length, 1, 'a hint is part of screen mode');
  assert.equal(c.asked[0].messages.find((m) => m.role === 'system').content.startsWith('Previous meetings'), true);
  assert.match(textOf(c.asked[0]), /Them: Tell me about your last job\./);
  assert.equal(c.kept.length, 1);
  assert.equal(c.sent.pop()[1].followUps || false, false);
});

test('Hint, Why not the others, Similar question: one question each, the same model and the same picture', async (t) => {
  const c = await cue(t);
  await c.run('assist', '');
  assert.deepEqual(plain(c.sent[c.sent.length - 1]), ['llm:done', { followUps: true }]);
  assert.equal(c.asked.length, 1, 'nothing is asked without a press');
  for (const mode of ['hint', 'others', 'similar']) await c.run(mode, '', { followUp: true });
  assert.equal(c.asked.length, 4);
  assert.equal(c.pictures(), 1, 'no new picture');
  assert.deepEqual(c.asked.map((r) => [r.model, pictureOf(r)]), Array(4).fill(['m-fast', 'picture 1']));
  assert.match(textOf(c.asked[1]), /Give me a hint, not the answer/);
  assert.doesNotMatch(textOf(c.asked[1]), /6 N/);
  assert.match(textOf(c.asked[2]), /Your answer was:\n\*\*C\. 6 N\*\*/);
  assert.match(textOf(c.asked[3]), /similar question/);
  // The typed text after a new practice question can be the person's answer to it.
  await c.run('ask', 'B');
  assert.match(textOf(c.asked[4]), /You wrote this to me just before:[\s\S]*say first if my answer is right[\s\S]*Question: B$/);
  assert.equal(pictureOf(c.asked[4]), 'picture 2');
  await c.run('ask', 'And now?');
  assert.doesNotMatch(textOf(c.asked[5]), /just before/);
  assert.equal(c.kept.length, 0, 'not part of a meeting and its notes');
});

test('a hint before the answer looks at the screen of now, and knows the question in the box', async (t) => {
  const c = await cue(t);
  await c.run('hint', 'How big is the force?');
  assert.equal(c.words(), 'Which rule joins force and mass?');
  assert.match(textOf(c.asked[0]), /My question about the screen: How big is the force\?/);
  await c.run('hint', '', { followUp: true });
  assert.match(textOf(c.asked[1]), /How big is the force\?[\s\S]*the next one:\nWhich rule joins/);
  assert.equal(c.pictures(), 1);
});

test('no picture of the screen: cue says so and asks nothing', async (t) => {
  const c = await cue(t, { noPicture: true });
  await c.run('assist', '');
  assert.equal(c.asked.length, 0);
  assert.match(c.sent[c.sent.length - 1][1].message, /^Screen capture/);
  await c.run('ask', 'What is 2 + 2?');
  assert.equal(c.asked.length, 1, 'a typed question still gets its answer');
});

test('screen mode never listens: not from the bar, not from another program', async () => {
  const sent = [];
  const settings = { panelMode: 'screen' };
  const ctx = vm.createContext({
    state: { capturing: false }, desiredCaptureState: false, captureTransition: Promise.resolve(false), localWhisperTranscriber: null, send: (...a) => sent.push(a),
    store: { getSettings: () => settings }, ipcMain: { handle: (n, f) => { ctx[n] = f; } }, panelMode: () => settings.panelMode,
    startSttSession: () => { throw new Error('a session started'); },
  });
  vm.runInContext(`let sttDisabled = false; ${fnFrom(main, 'async function setCapturing(active) {')}\n${between("ipcMain.handle('capture:toggle'", "ipcMain.handle('capture:state'")}`, ctx);
  assert.equal(await ctx['capture:toggle'](), false);
  assert.equal(await ctx['capture:toggle'](), false, 'the next press is a start again, not a stop');
  assert.deepEqual([ctx.state.capturing, ctx.desiredCaptureState, sent.length], [false, false, 0]);
  const link = readSource('src/applink.js');
  const handler = vm.runInNewContext(`(${/link\.action\('set_capturing', (\{[\s\S]*?\n  \})\);/.exec(link)[1]}).handler`, {
    deps: { setCapturing: assert.fail, screenMode: () => true }, link: { record() {} },
  });
  assert.deepEqual(plain(handler({ active: true }, { caller: { name: 'x' } })), { capturing: false });
});

test('a session that an assistant started or stopped counts as one of the person: the switch and the button know it', async () => {
  const settings = { panelMode: 'meeting', sttProvider: 'local' };
  let loaded;
  const ctx = vm.createContext({
    state: { capturing: false }, desiredCaptureState: false, captureTransition: Promise.resolve(false), transcript: [], send() {}, console: { log() {} },
    store: { getSettings: () => settings }, ipcMain: { handle: (n, f) => { ctx[n] = f; } }, panelMode: () => settings.panelMode, startSttSession() {},
    localWhisperTranscriber: { forceStop: async () => {} }, startLocalWhisper: () => new Promise((done) => { loaded = done; }),
    createSlideStore: () => ({}), getSlidesConfig: () => ({}), startSlideLoop() {}, stopSlideLoop() {}, stopFlushLoop() {}, stopStreamingSTT() {}, takeHeldAudio() {}, sendHeldAudio: async () => {}, stopLocalWhisper: async () => {},
    meetingMemory: null, slideStore: null, buffers: {}, ...Object.fromEntries(['publikSttBatchers', 'vad', 'ringBuffers'].map((n) => [n, { you: { reset() {}, clear() {} }, them: { reset() {}, clear() {} } }])),
  });
  // What main.js gives to src/applink.js.
  const given = /startAppLink\(\{[\s\S]*?\n {4}setCapturing(?:: (\w+))?,/.exec(main)[1] || 'setCapturing';
  vm.runInContext(`let sttDisabled = false, slideDisabled, slideTxCursor, slideLastHash, slideStableCount; ${fnFrom(main, 'async function setCapturing(active) {')}\n${between('function isListening()', "ipcMain.handle('capture:state'")}; assistant = ${given}; listening = isListening;`, ctx);
  const starts = ctx.assistant(true); // the local model takes some seconds to load
  await new Promise(setImmediate);
  assert.equal(ctx.listening(), true, 'the switch to screen mode must ask now, or cue listens in screen mode a moment later');
  loaded(); await starts;
  assert.equal(ctx.state.capturing, true);
  await ctx['capture:toggle']();
  assert.equal(ctx.state.capturing, false, 'the first press on End session ends it');
});

test('the microphone is not asked for and not needed in screen mode; the screen still is', async () => {
  const start = async (panelMode, { mic, screen }) => {
    const asked = [];
    const done = await vm.runInNewContext(`${between('function permissionsDone(', "ipcMain.handle('permissions:check'")}\n${between('async function requestPermissions(', 'function createPermissionsWindow(')}; requestPermissions()`, {
      process: { platform: 'darwin' }, panelMode: () => panelMode, verifyScreenAccess: async () => screen, getPermissionStatus: async () => ({ mic, screen }),
      systemPreferences: { getMediaAccessStatus: () => mic, askForMediaAccess: async () => { asked.push('mic'); } }, desktopCapturer: { getSources: async () => { asked.push('screen'); return []; } },
    });
    return [done, asked];
  };
  assert.deepEqual(await start('screen', { mic: 'denied', screen: 'granted' }), [true, []]);
  assert.deepEqual(await start('screen', { mic: 'not-determined', screen: 'denied' }), [false, ['screen']]);
  assert.deepEqual(await start('meeting', { mic: 'denied', screen: 'granted' }), [false, ['mic']]);
});

test('the permission window: "only my screen" takes the microphone out, and Continue works', async () => {
  const page = readSource('renderer/permissions.html');
  const elements = {};
  const element = () => {
    const names = new Set(), on = {};
    return { textContent: '', innerHTML: 'Text', className: '', on, names, addEventListener: (k, fn) => { on[k] = fn; },
      classList: { add: (n) => names.add(n), remove: (n) => names.delete(n), toggle: (n, yes) => (yes ? names.add(n) : names.delete(n)) } };
  };
  let mode = 'meeting';
  const window = { cue: { platform: 'darwin', permissionsCheck: async () => ({ mic: 'denied', screen: 'granted', screenOnly: mode === 'screen' }), panelModeSet: async (m) => { mode = m; return m; }, log: assert.fail } };
  vm.runInNewContext(page.match(/<script>([\s\S]*)<\/script>/)[1], { window, PublikReport: { mount() {} }, setInterval() {}, document: { getElementById: (id) => (elements[id] ??= element()) } });
  await new Promise(setImmediate);
  assert.equal(elements['continue-btn'].disabled, true);
  await elements['mode-btn'].on.click();
  assert.equal(mode, 'screen');
  assert.match(elements['row-mic'].className, /hidden/);
  assert.equal(elements['continue-btn'].disabled, false);
  assert.doesNotMatch(elements['perm-desc'].innerHTML, /Microphone/);
  await elements['mode-btn'].on.click();
  assert.equal(mode, 'meeting');
  assert.equal(elements['continue-btn'].disabled, true);
});

test('who has cue already stays in meeting mode, and the page cannot put an old mode back', () => {
  const store = readSource('src/store.js');
  assert.match(store, /panelMode: 'meeting',/);
  assert.match(store, /RENDERER_READ_ONLY = \[[^\]]*'panelMode', 'screenPanelW', 'screenPanelH'\]/);
});

test('each step and each choice stands on its own line', () => {
  const renderer = readSource('renderer/renderer.js');
  const render = vm.runInNewContext(`${renderer.match(/ {2}function esc\(s\) \{[^\n]*\n/)[0]}${fnFrom(renderer, '  function renderMarkdown(text) {')}; renderMarkdown`);
  assert.equal(render('**C**\n\n1. One\nstill one\n2. Two\nA) Red\nB. Blue'),
    '<p><strong>C</strong></p><p class="md-step">1. One still one</p><p class="md-step">2. Two</p><p class="md-step">A) Red</p><p class="md-step">B. Blue</p>');
  assert.equal(render('In 2. place\nA plan. 3 items'), '<p>In 2. place A plan. 3 items</p>');
});

test('a note about the microphone or the meeting audio goes away with the switch to screen mode; others stay', () => {
  const renderer = readSource('renderer/renderer.js');
  const after = (mode, text) => {
    const shown = { 'cue-status': true, 'mic-perm-banner': true };
    vm.runInNewContext(`let screenMode = false; ${renderer.slice(renderer.indexOf('  // A note of the session that ended'), renderer.indexOf('  // The answer is main\'s: a running session asks first'))}; applyMode(${JSON.stringify(mode)})`, {
      document: { getElementById: (id) => ({ textContent: text, classList: { remove: () => { shown[id] = false; } } }), querySelectorAll: () => [], documentElement: { classList: { toggle() {} } } },
      settings: {}, inputFromSTT: false, hardClearSTTFill() {}, removeFollowUps() {}, paintPlaceholder() {}, showExample() {}, messages: { querySelector: () => null },
    });
    return shown;
  };
  // Every note of startMic and startSystemAudio, so that a new one is not forgotten.
  const capture = renderer.slice(renderer.indexOf('async function startMic('), renderer.indexOf('// Meeting audio on or off.'));
  const notes = [...capture.matchAll(/showStatus\(([\s\S]*?)\);\n/g)].map((m) => m[1]);
  assert.ok(notes.length >= 10, `${notes.length} notes`);
  for (const note of notes) assert.equal(after('screen', note)['cue-status'], false, note);
  assert.deepEqual(after('screen', 'Meeting notes saved (4 turns).'), { 'cue-status': true, 'mic-perm-banner': false });
  assert.deepEqual(after('meeting', 'Meeting audio is off: cue hears only your microphone'), { 'cue-status': true, 'mic-perm-banner': true });
});
