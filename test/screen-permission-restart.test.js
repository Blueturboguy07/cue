// macOS: Screen Recording was switched on while cue ran, and the window still said "Not granted" with no way on
// (bug report, macOS 15.7.3, cue 0.2.30). macOS gives it to cue only after a restart.
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { readSource } = require('./source-text');

const main = readSource('main.js');
const page = readSource('renderer/permissions.html');
const between = (from, to) => main.slice(main.indexOf(from), main.indexOf(to));
const plain = (v) => JSON.parse(JSON.stringify(v));

function permissions({ platform = 'darwin', screen = 'denied', fresh = 'true' }) {
  const seen = { helper: 0, captures: 0 };
  const code = between('async function verifyScreenAccess(', 'async function requestPermissions(');
  const check = vm.runInNewContext(`${code}; getPermissionStatus`, {
    process: { platform }, isMac: platform === 'darwin',
    systemPreferences: { getMediaAccessStatus: (kind) => (kind === 'screen' ? screen : 'granted') },
    desktopCapturer: { getSources: async () => { seen.captures++; return []; } },
    require: () => ({ execFile: (file, args, options, done) => { seen.helper++; assert.equal(file, '/usr/bin/osascript'); done(null, `${fresh}\n`); } }),
  });
  return { check, seen };
}

test('the status says when only a restart is missing', async () => {
  assert.deepEqual(plain(await permissions({}).check()), { mic: 'granted', screen: 'denied', restart: true });
  assert.deepEqual(plain(await permissions({ fresh: 'false' }).check()), { mic: 'granted', screen: 'denied', restart: false });
  const granted = permissions({ screen: 'granted' });
  assert.deepEqual(plain(await granted.check()), { mic: 'granted', screen: 'granted' });
  assert.equal(granted.seen.helper, 0);
});

test('the quiet check starts no capture, so macOS does not ask; Windows and Linux start no helper', async () => {
  const quiet = permissions({ fresh: 'false' });
  await quiet.check(true);
  assert.equal(quiet.seen.captures, 0);
  for (const platform of ['win32', 'linux']) {
    const other = permissions({ platform });
    assert.equal('restart' in (await other.check()), false);
    assert.equal(other.seen.helper, 0);
  }
});

function restart(messages = []) {
  const calls = [];
  let press;
  vm.runInNewContext(between('let restarting = false;', '// -------- shortcuts'), {
    ipcMain: { on: (_name, fn) => { press = fn; } }, updateMessages: new Map(messages.map((m, i) => [i, m(calls)])),
    app: { relaunch: () => calls.push('relaunch'), quit: () => calls.push('quit') },
  });
  press(); press();
  return calls;
}

test('two clicks start one new cue; a ready update restarts cue itself', () => {
  assert.deepEqual(restart(), ['relaunch', 'quit']);
  const update = (label) => (calls) => ({ message: { buttons: [label, 'Later'] }, resolve: (r) => calls.push(`update ${r.response}`) });
  assert.deepEqual(restart([update('Restart Now')]), ['update 0']);
  assert.deepEqual(restart([update('OK')]), ['relaunch', 'quit']);
  assert.match(readSource('publik-updater.cjs'), /buttons: \['Restart Now', 'Later'\]/);
});

async function openPage(status, platform = 'darwin') {
  const elements = {};
  const element = () => {
    const names = new Set(), on = {};
    return { textContent: '', innerHTML: 'Tip', className: '', on, names, addEventListener: (k, fn) => { on[k] = fn; },
      classList: { add: (n) => names.add(n), remove: (n) => names.delete(n), toggle: (n, yes) => (yes ? names.add(n) : names.delete(n)) } };
  };
  let restarts = 0, tick;
  const cue = { platform, openPane() {}, permissionsCheck: async () => status.now, permissionsRestart: () => { restarts++; }, log: assert.fail };
  vm.runInNewContext(page.match(/<script>([\s\S]*)<\/script>/)[1], {
    window: { cue }, PublikReport: { mount() {} }, setInterval: (fn) => { tick = fn; },
    document: { getElementById: (id) => (elements[id] ??= element()) },
  });
  await new Promise(setImmediate);
  return { elements, tick: () => tick(), restarts: () => restarts };
}

test('the window changes to one button, "Restart cue", when the switch goes on', async () => {
  const status = { now: { mic: 'granted', screen: 'denied', restart: false } };
  const { elements, tick, restarts } = await openPage(status);
  assert.match(elements['status-screen'].textContent, /^Not granted/);
  assert.equal(elements['restart-btn'].names.has('hidden'), true);
  status.now = { mic: 'granted', screen: 'denied', restart: true };
  await tick();
  assert.equal(elements['status-screen'].textContent, 'Allowed — restart cue to use it');
  assert.equal(elements['restart-btn'].names.has('hidden'), false);
  assert.equal(elements['continue-btn'].names.has('hidden'), true);
  elements['restart-btn'].on.click();
  assert.equal(restarts(), 1);
});

test('the switch is on for an older cue: Check Again says what to do', async () => {
  for (const platform of ['darwin', 'win32']) {
    const { elements } = await openPage({ now: { mic: 'granted', screen: 'denied', restart: false } }, platform);
    assert.equal(elements['perm-note'].innerHTML, 'Tip');
    // The box of macOS has its own button to the Settings, so Check Again alone is enough.
    await elements['check-btn'].on.click();
    if (platform === 'darwin') assert.match(elements['perm-note'].innerHTML, /older cue.*Remove every cue in that list with <strong>−<\/strong>, then add cue again with <strong>\+<\/strong>/);
    else assert.equal(elements['perm-note'].innerHTML, 'Tip');
  }
});

test('the microphone is missing too: the window names both steps, and sees the microphone without Check Again', async () => {
  const status = { now: { mic: 'denied', screen: 'denied', restart: true } };
  const { elements, tick } = await openPage(status);
  assert.match(elements['perm-note'].innerHTML, /Two steps left.*allow the microphone, then click <strong>Restart cue/);
  status.now = { mic: 'granted', screen: 'denied', restart: true };
  await tick();
  assert.equal(elements['status-mic'].textContent, 'Granted');
  assert.match(elements['perm-note'].innerHTML, /One step left/);
});
