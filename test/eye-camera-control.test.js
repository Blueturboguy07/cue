// cue Camera from Settings, written from the contract in docs/eye-contact/CAMERA.md and APP.md and the
// rules given with it. The operating system is faked at its own edge (the macOS activation addon, the
// Windows registration program and PowerShell); the engine is the stand-in child process.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { session, sleep, until, status } = require('./eye-contact-standin');

const ROOT = path.join(__dirname, '..');
const EXTENSION = 'com.cue.overlay.camera.systemextension';
const SID = 'S-1-5-21-1-2-3-1001';
const realPlatform = process.platform;

let execFake = null;
const load = Module._load;
function loadCueCamera() {
  Module._load = function (request, parent, isMain) {
    if (request === 'node:child_process' && parent?.filename.endsWith('cue-camera.js')) {
      return { execFile: (...args) => execFake(...args) };
    }
    return load.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve('../src/cue-camera')];
    return require('../src/cue-camera').CueCamera;
  } finally {
    Module._load = load;
  }
}

function pretend(t, platform, resources) {
  const before = process.resourcesPath;
  const root = process.env.SystemRoot;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  process.resourcesPath = resources;
  process.env.SystemRoot ||= '/windows';
  t.after(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
    process.resourcesPath = before;
    if (root === undefined) delete process.env.SystemRoot;
  });
}

function temp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cue-cam-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---- the macOS side ------------------------------------------------------
// `os` is what macOS really has: state 'available' | 'installed' | 'update', ready = the camera is visible.
function macWorld(t, { state = 'available', ready = state !== 'available', inApps = true, missing = null, auto = true } = {}) {
  const contents = path.join(temp(t), 'cue.app', 'Contents');
  const resources = path.join(contents, 'Resources');
  const files = {
    addon: path.join(resources, 'cue-camera-activation.node'),
    profile: path.join(contents, 'embedded.provisionprofile'),
    extension: path.join(contents, 'Library', 'SystemExtensions', EXTENSION),
  };
  fs.mkdirSync(resources, { recursive: true });
  fs.mkdirSync(files.extension, { recursive: true });
  fs.writeFileSync(files.addon, 'x');
  fs.writeFileSync(files.profile, 'x');
  if (missing) fs.rmSync(files[missing], { recursive: true });
  const world = { state, ready, inApps, auto, requests: [], pending: [] };
  const addon = {
    ready: () => world.ready,
    request(action, callback) {
      const request = { action, answer: (s, code) => callback({ state: s, code }) };
      world.requests.push(request);
      if (action === null && world.auto) setImmediate(() => request.answer(world.state));
      else world.pending.push(request);
    },
  };
  world.changes = () => world.requests.filter((r) => r.action !== null).map((r) => r.action);
  world.take = async (action) => {
    await until(() => world.pending.some((r) => r.action === action), `a request(${action})`);
    return world.pending.splice(world.pending.findIndex((r) => r.action === action), 1)[0];
  };
  Module._cache[files.addon] = { id: files.addon, filename: files.addon, loaded: true, exports: addon };
  t.after(() => { delete Module._cache[files.addon]; });
  pretend(t, 'darwin', resources);
  world.app = { isPackaged: true, isInApplicationsFolder: () => world.inApps };
  return world;
}

// ---- the Windows side ----------------------------------------------------
// owner: the support package belongs to this user. registered: null means Windows did not say.
function winWorld(t, { owner = false, older = false, registered = false, saved = false, missing = null } = {}) {
  const resources = temp(t);
  const dir = path.join(resources, 'cue-camera');
  fs.mkdirSync(dir);
  const register = path.join(dir, 'cue-camera-register.exe');
  const msi = path.join(dir, 'cue-camera-support-x64.msi');
  fs.writeFileSync(register, 'x');
  fs.writeFileSync(msi, 'x');
  if (missing) fs.rmSync(missing === 'register' ? register : msi);
  const world = { owner, older, registered, saved, calls: [], msiError: null, removeError: null, hold: null };
  execFake = (file, args, options, callback) => {
    const done = (error, stdout = '') => setImmediate(() => callback(error, { stdout, stderr: '' }));
    if (file === register) {
      if (args[0] === 'sid') return done(null, `${SID}\r\n`);
      world.calls.push(args[0]);
      if (args[0] === 'remove' && world.removeError) return done(world.removeError);
      world.registered = args[0] === 'enable';
      return done(null);
    }
    const script = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
    if (/msiexec/i.test(script)) {
      // The installer only runs (and asks for elevation) when the support is missing or old.
      if (world.owner && !world.older) return done(null);
      world.calls.push('installer');
      if (world.msiError) return done(Object.assign(new Error('installer'), { code: world.msiError }));
      world.owner = true;
      world.older = false;
      return done(null);
    }
    world.calls.push('status');
    const answer = JSON.stringify(world.owner ? { owned: true, older: world.older, registered: world.registered } : { owned: false });
    if (world.hold) return world.hold.push(() => done(null, answer));
    return done(null, answer);
  };
  world.changes = () => world.calls.filter((c) => c !== 'status');
  pretend(t, 'win32', resources);
  world.app = { isPackaged: true };
  return world;
}

function camera(t, world, { stop = async () => {}, resume = () => {}, supported = true } = {}) {
  const CueCamera = loadCueCamera();
  const seen = [];
  const log = [];
  const cam = new CueCamera({
    app: world.app, supported,
    windowsEnabled: () => world.saved,
    saveWindowsEnabled: (v) => { world.saved = v; },
    publish: () => seen.push(cam.view),
    stop: () => { log.push('stop'); return stop(); },
    resume: () => { log.push('resume'); resume(); },
  });
  t.after(() => clearTimeout(cam.refreshTimer));
  cam.seen = seen;
  cam.log = log;
  return cam;
}

const settled = async (cam) => { await until(() => !cam.operation && !cam.query, 'the camera to settle'); await sleep(5); };
const opened = async (cam, options) => { cam.refresh(options); await settled(cam); return cam; };
const shows = (cam, state, installed, busy = false) => assert.deepStrictEqual(cam.view, { state, installed, busy });

// ---- nothing happens without the click -----------------------------------

for (const state of ['available', 'installed']) {
  test(`macOS: starting cue and opening Settings only ask for the state (${state})`, async (t) => {
    const world = macWorld(t, { state });
    const cam = await opened(camera(t, world), { replace: true });
    await opened(cam);
    assert.deepStrictEqual(world.changes(), []);
    shows(cam, state, state === 'installed');
  });
}

for (const [name, have, view] of [
  ['never installed', {}, ['available', false]],
  ['installed', { owner: true, registered: true, saved: true }, ['installed', true]],
  ['older', { owner: true, older: true, registered: true, saved: true }, ['update', true]],
]) {
  test(`Windows: starting cue and opening Settings only ask for the state (${name})`, async (t) => {
    const world = winWorld(t, have);
    const cam = await opened(camera(t, world), { replace: true });
    await opened(cam);
    await sleep(50);
    assert.deepStrictEqual(world.changes(), []);
    shows(cam, ...view);
  });
}

test('Windows: support removed outside cue is not shown as installed', async (t) => {
  for (const have of [{ owner: false, saved: true }, { owner: true, registered: false, saved: true }]) {
    const cam = await opened(camera(t, winWorld(t, have)));
    shows(cam, 'available', false);
    assert.ok(!cam.virtualEnabled);
  }
});

test('Windows: when Windows cannot say, the saved choice decides, also after a restart', async (t) => {
  for (const saved of [true, false]) {
    const cam = await opened(camera(t, winWorld(t, { owner: true, registered: null, saved })));
    shows(cam, saved ? 'installed' : 'available', saved);
  }
});

test('Windows: an older support is replaced only after the click', async (t) => {
  const world = winWorld(t, { owner: true, older: true, registered: true, saved: true });
  const cam = await opened(camera(t, world), { replace: true });
  assert.deepStrictEqual(world.changes(), []);
  cam.change(true);
  cam.change(true);
  await settled(cam);
  assert.deepStrictEqual(world.changes(), ['installer', 'enable']);
  shows(cam, 'installed', true);
});

// ---- always true ----------------------------------------------------------

test('macOS: a failed or refused installation is not shown as installed, before or after a restart', async (t) => {
  const world = macWorld(t);
  const cam = await opened(camera(t, world));
  cam.change(true);
  shows(cam, 'installing', false, true);
  const request = await world.take(true);
  request.answer('needsApproval');
  shows(cam, 'needsApproval', false, true);
  request.answer('failed', 4);
  await settled(cam);
  shows(cam, 'failed', false);
  await opened(cam);
  assert.strictEqual(cam.view.installed, false);
  assert.ok(!cam.virtualEnabled);
  shows(await opened(camera(t, world)), 'available', false);
});

test('macOS: a failed removal stays shown as installed, before and after a restart', async (t) => {
  const world = macWorld(t, { state: 'installed' });
  const cam = await opened(camera(t, world));
  cam.change(false);
  (await world.take(false)).answer('failed', 1);
  await settled(cam);
  assert.strictEqual(cam.view.installed, true);
  assert.strictEqual(cam.view.busy, false);
  assert.ok(cam.virtualEnabled);
  await opened(cam);
  shows(cam, 'installed', true);
  shows(await opened(camera(t, world)), 'installed', true);
});

test('macOS: a removal that needs a restart does not use the camera any more', async (t) => {
  const world = macWorld(t, { state: 'installed' });
  const cam = await opened(camera(t, world));
  cam.change(false);
  (await world.take(false)).answer('needsRestart');
  await settled(cam);
  assert.strictEqual(cam.view.state, 'needsRestart');
  assert.ok(!cam.virtualEnabled);
  await opened(cam);
  assert.strictEqual(cam.view.state, 'needsRestart');
});

test('macOS: from outside Applications nothing is asked for and Settings says why', async (t) => {
  const world = macWorld(t, { inApps: false });
  const cam = await opened(camera(t, world), { replace: true });
  cam.change(true);
  await settled(cam);
  shows(cam, 'moveToApplications', false);
  assert.deepStrictEqual(world.changes(), []);
});

test('Windows: a cancelled installation is not shown as installed, before or after a restart', async (t) => {
  const world = winWorld(t);
  world.msiError = 1223;
  const cam = await opened(camera(t, world));
  cam.change(true);
  await settled(cam);
  shows(cam, 'failed', false);
  assert.strictEqual(world.saved, false);
  assert.deepStrictEqual(world.changes(), ['installer']);
  shows(await opened(camera(t, world)), 'available', false);
});

test('Windows: a cancelled update leaves the old support shown and offered again', async (t) => {
  const world = winWorld(t, { owner: true, older: true, registered: true, saved: true });
  world.msiError = 1223;
  const cam = await opened(camera(t, world));
  cam.change(true);
  await settled(cam);
  assert.strictEqual(cam.view.installed, true);
  assert.strictEqual(cam.view.busy, false);
  await opened(cam);
  shows(cam, 'update', true);
});

test('Windows: a failed removal stays installed, a finished one stays removed after a restart', async (t) => {
  const world = winWorld(t, { owner: true, registered: true, saved: true });
  world.removeError = new Error('remove failed');
  const cam = await opened(camera(t, world));
  cam.change(false);
  await settled(cam);
  assert.strictEqual(cam.view.installed, true);
  assert.strictEqual(world.saved, true);
  world.removeError = null;
  cam.change(false);
  await settled(cam);
  shows(cam, 'available', false);
  shows(await opened(camera(t, world)), 'available', false);
});

test('macOS: a late answer to a status question changes nothing while installing', async (t) => {
  const world = macWorld(t);
  const cam = await opened(camera(t, world));
  world.auto = false;
  cam.refresh();
  const late = await world.take(null);
  cam.change(true);
  late.answer('installed');
  await sleep(20);
  shows(cam, 'installing', false, true);
  assert.ok(!cam.virtualEnabled);
  assert.deepStrictEqual(cam.log, []);
  world.auto = true;
  (await world.take(true)).answer('failed', 1);
  await settled(cam);
  shows(cam, 'failed', false);
});

test('Windows: a late answer to a status question changes nothing while removing', async (t) => {
  const world = winWorld(t, { owner: true, registered: true, saved: true });
  const cam = await opened(camera(t, world));
  world.hold = [];
  cam.refresh();
  await until(() => world.hold.length === 1, 'the status question');
  cam.change(false);
  shows(cam, 'removing', true, true);
  assert.ok(!cam.virtualEnabled, 'the camera being removed is not used');
  const answer = world.hold.pop();
  world.hold = null;
  answer();
  await settled(cam);
  shows(cam, 'available', false);
  assert.ok(!cam.seen.some((v) => v.state === 'installed' && v.busy));
});

// ---- a package without a camera ------------------------------------------

for (const missing of ['addon', 'profile', 'extension']) {
  test(`macOS: a package without the ${missing} has no control and asks macOS nothing`, async (t) => {
    const world = macWorld(t, { missing });
    const cam = camera(t, world);
    cam.refresh({ replace: true });
    cam.change(true);
    await cam.known();
    assert.strictEqual(cam.view, null);
    assert.ok(!cam.virtualEnabled);
    assert.deepStrictEqual(world.requests, []);
  });
}

for (const missing of ['register', 'msi']) {
  test(`Windows: a package without the ${missing} file has no control and runs nothing`, async (t) => {
    const world = winWorld(t, { missing });
    const cam = camera(t, world);
    cam.refresh({ replace: true });
    cam.change(true);
    await cam.known();
    assert.strictEqual(cam.view, null);
    assert.ok(!cam.virtualEnabled);
    assert.deepStrictEqual(world.calls, []);
  });
}

// ---- together with the engine --------------------------------------------

async function cue(t, world, { enabled = true } = {}) {
  const s = await session(t);
  const cam = camera(t, world, {
    stop: () => s.app.stop(),
    resume: () => s.app.settings.enabled && s.app.startAfterStop(),
  });
  s.app.virtualEnabled = () => cam.virtualEnabled;
  s.cam = cam;
  s.sinks = () => s.engines.map((e) => e.got.find((m) => m.cmd === 'start')?.sink);
  await opened(cam);
  if (enabled) { s.on(); await s.started(1); await s.say(status()); }
  return s;
}

test('without a camera in the package eye contact goes straight to the preview', async (t) => {
  const s = await cue(t, macWorld(t, { missing: 'profile' }));
  assert.deepStrictEqual(s.engine.got.filter((m) => m.cmd === 'start').map((m) => m.sink), ['preview']);
  assert.strictEqual(s.app.view.virtual, 'unavailable');
});

test('a removal stops the engine first, uses the preview while it waits, and stays there', async (t) => {
  const world = macWorld(t, { state: 'installed' });
  const s = await cue(t, world);
  assert.deepStrictEqual(s.sinks(), ['virtual']);
  s.cam.change(false);
  const request = await world.take(false);
  assert.ok(s.engines[0].got.some((m) => m.cmd === 'stop'), 'the engine was told to stop before macOS was asked');
  await until(() => s.engines[0].left, 'the first engine to leave');
  request.answer('needsApproval');
  await s.started(2);
  assert.deepStrictEqual(s.sinks(), ['virtual', 'preview']);
  assert.strictEqual(s.cam.view.busy, true);
  world.state = 'available';
  request.answer('completed');
  await settled(s.cam);
  await sleep(500);
  shows(s.cam, 'available', false);
  assert.deepStrictEqual(s.sinks(), ['virtual', 'preview']);
});

test('a removal that fails goes back to cue Camera', async (t) => {
  const world = macWorld(t, { state: 'installed' });
  const s = await cue(t, world);
  s.cam.change(false);
  const request = await world.take(false);
  await s.started(2);
  const answered = Date.now();
  request.answer('failed', 13);
  await s.started(3);
  assert.ok(Date.now() - answered < 5000, `back on the camera only after ${Date.now() - answered} ms`);
  assert.deepStrictEqual(s.sinks(), ['virtual', 'preview', 'virtual']);
});

test('a removal with eye contact off starts nothing', async (t) => {
  const world = macWorld(t, { state: 'installed' });
  const s = await cue(t, world, { enabled: false });
  s.cam.change(false);
  (await world.take(false)).answer('completed');
  await settled(s.cam);
  await sleep(500);
  assert.strictEqual(s.engines.length, 0);
});

test('Windows: a removal stops the engine before it removes, then eye contact resumes in the preview', async (t) => {
  const world = winWorld(t, { owner: true, registered: true, saved: true });
  const s = await cue(t, world);
  let leftFirst = null;
  const push = world.calls.push.bind(world.calls);
  world.calls.push = (call) => { if (call === 'remove') leftFirst = !!s.engines[0].got.some((m) => m.cmd === 'stop'); return push(call); };
  s.cam.change(false);
  await settled(s.cam);
  await s.started(2);
  assert.strictEqual(leftFirst, true);
  assert.deepStrictEqual(s.sinks(), ['virtual', 'preview']);
});

test('installing moves eye contact to cue Camera once the camera appears', async (t) => {
  const world = macWorld(t);
  const s = await cue(t, world);
  assert.deepStrictEqual(s.sinks(), ['preview']);
  s.cam.change(true);
  const request = await world.take(true);
  world.state = 'installed';
  request.answer('completed');
  await settled(s.cam);
  await sleep(300);
  assert.deepStrictEqual(s.sinks(), ['preview'], 'the camera is not visible yet');
  world.ready = true;
  await until(() => s.engines.length === 2, 'the move to the camera', 6000);
  await s.started(2);
  assert.deepStrictEqual(s.sinks(), ['preview', 'virtual']);
});

test('an approval given later, in System Settings, moves eye contact to cue Camera', async (t) => {
  const world = macWorld(t, { state: 'needsApproval', ready: false });
  const s = await cue(t, world);
  assert.deepStrictEqual(s.sinks(), ['preview']);
  shows(s.cam, 'needsApproval', false);
  world.state = 'installed';
  world.ready = true;
  await until(() => s.engines.length === 2, 'the move to the camera', 6000);
  await s.started(2);
  assert.deepStrictEqual(s.sinks(), ['preview', 'virtual']);
  shows(s.cam, 'installed', true);
});

// ---- after an app update ---------------------------------------------------

test('after an update an installed older camera is replaced, once', async (t) => {
  const world = macWorld(t, { state: 'update' });
  const cam = camera(t, world);
  cam.refresh({ replace: true });
  const request = await world.take(true);
  world.state = 'installed';
  request.answer('completed');
  await settled(cam);
  await opened(cam);
  assert.deepStrictEqual(world.changes(), [true]);
  shows(cam, 'installed', true);
});

test('after an update outside Applications the older camera is left alone', async (t) => {
  const world = macWorld(t, { state: 'update', inApps: false });
  const cam = await opened(camera(t, world), { replace: true });
  await sleep(50);
  assert.deepStrictEqual(world.changes(), []);
  shows(cam, 'update', true);
});

test('opening Settings later never replaces a camera by itself', async (t) => {
  const world = macWorld(t, { state: 'installed' });
  const cam = await opened(camera(t, world), { replace: true });
  world.state = 'update';
  await opened(cam);
  await sleep(50);
  assert.deepStrictEqual(world.changes(), []);
  shows(cam, 'update', true);
});

test('macOS: a status question that fails is said, and does not undo what is known', async (t) => {
  const broken = macWorld(t, { state: 'failed', ready: false });
  shows(await opened(camera(t, broken)), 'failed', false);
  const world = macWorld(t, { state: 'installed' });
  const cam = await opened(camera(t, world));
  world.state = 'failed';
  await opened(cam);
  shows(cam, 'installed', true);
});

const settingsText = (view) => { const page = settingsPage(); page.show(view); return page.byId('cue-camera-status').textContent; };

for (const code of [3010, 1641]) {
  test(`Windows: an installer that wants a restart (${code}) is not called a failure`, async (t) => {
    const world = winWorld(t);
    world.msiError = code;
    const cam = await opened(camera(t, world));
    cam.change(true);
    await settled(cam);
    assert.match(settingsText(cam.view), /restart/i);
    assert.deepStrictEqual(world.changes(), ['installer']);
  });
}

test('Windows: only a refused access sends the user to Windows Settings', async (t) => {
  for (const [stderr, text] of [['error 0x80070005', /Windows Settings/], ['something else', /Could not set up/]]) {
    const world = winWorld(t);
    const fake = execFake;
    execFake = (file, args, options, callback) => (args[0] === 'enable'
      ? setImmediate(() => callback(Object.assign(new Error('enable'), { stderr }), { stdout: '', stderr }))
      : fake(file, args, options, callback));
    const cam = await opened(camera(t, world));
    cam.change(true);
    await settled(cam);
    assert.match(settingsText(cam.view), text);
    assert.strictEqual(world.saved, false);
  }
});

test('Windows: installing with eye contact on moves it to cue Camera, and the choice is kept', async (t) => {
  const world = winWorld(t);
  const s = await cue(t, world);
  s.cam.change(true);
  await settled(s.cam);
  await until(() => s.engines.length === 2, 'the move to the camera', 5000);
  await s.started(2);
  assert.deepStrictEqual(s.sinks(), ['preview', 'virtual']);
  assert.strictEqual(world.saved, true);
  world.registered = null;
  shows(await opened(camera(t, world)), 'installed', true);
});

// ---- two fast clicks --------------------------------------------------------

for (const [state, first] of [['available', true], ['installed', false]]) {
  test(`two fast clicks give one request (${first ? 'install' : 'remove'})`, async (t) => {
    const world = macWorld(t, { state });
    const cam = await opened(camera(t, world));
    cam.change(first);
    cam.change(first);
    cam.change(!first);
    await world.take(first);
    await sleep(50);
    assert.deepStrictEqual(world.changes(), [first]);
  });
}

// ---- main.js: the window's requests and the start ---------------------------

const MAIN = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
function handler(channel) {
  const from = MAIN.indexOf(`ipcMain.handle('${channel}'`);
  assert.ok(from >= 0, `main.js handles ${channel}`);
  return MAIN.slice(from, MAIN.indexOf('\n});', from) + 4);
}
function run(code, context) {
  const handlers = {};
  vm.runInNewContext(code, { ipcMain: { handle: (name, fn) => { handlers[name] = fn; } }, ...context });
  return handlers;
}

test('only a click from cue\'s own window, with yes or no, reaches the camera', () => {
  const changes = [];
  const own = {};
  const handlers = run(handler('eye-contact:camera'), {
    eyeContactSender: (event) => event === own, eyeContactView: () => ({}),
    cueCamera: { change: (v) => changes.push(v) },
  });
  for (const value of [undefined, null, 1, 0, 'true', {}, []]) handlers['eye-contact:camera'](own, value);
  handlers['eye-contact:camera']({}, true);
  assert.deepStrictEqual(changes, []);
  handlers['eye-contact:camera'](own, true);
  handlers['eye-contact:camera'](own, false);
  assert.deepStrictEqual(changes, [true, false]);
});

test('a settings patch from the window cannot set the saved Windows camera choice', (t) => {
  const dir = temp(t);
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return { app: { getPath: () => dir } };
    return load.call(this, request, parent, isMain);
  };
  delete require.cache[require.resolve('../src/store')];
  delete require.cache[require.resolve('../src/settings-store-core')];
  const store = require('../src/store');
  Module._load = load;
  const handlers = run(`${handler('settings:set')}\n${handler('eye-contact:set')}`, {
    store, sttDisabled: false, state: { capturing: false }, send: () => {}, ownKeyFailure: null,
    ownKeyFailedFor: () => false, publikPush: () => {}, checkSelectedOwnKey: () => {}, startSlideLoop: () => {},
    sttRouteOf: () => '', eyeContactSender: () => true, eyeContactView: () => ({}),
    normalizeEyeContact: require('../src/eye-contact').normalizeEyeContact,
    eyeContact: { configure: () => {} },
  });
  for (const saved of [false, true]) {
    store.setSettings({ cueCameraWindows: saved });
    for (const value of [!saved, null, 'yes', 1, 0, {}, undefined]) {
      handlers['settings:set']({}, { cueCameraWindows: value });
      handlers['eye-contact:set']({}, { cueCameraWindows: value });
      assert.strictEqual(store.getSettings().cueCameraWindows, saved, `after ${String(value)}`);
    }
  }
});

test('Settings asking for the state asks the camera, and only from cue\'s own window', () => {
  const asked = [];
  const own = {};
  const view = { cameraIsShown: true };
  const handlers = run(handler('eye-contact:get'), {
    eyeContactSender: (event) => event === own, eyeContactView: () => view,
    cueCamera: { refresh: (options) => asked.push(options) },
  });
  assert.strictEqual(handlers['eye-contact:get']({}), null);
  assert.strictEqual(asked.length, 0);
  assert.strictEqual(handlers['eye-contact:get'](own), view);
  assert.deepStrictEqual(asked, [undefined]);
});

test('main.js keeps the Windows camera choice in the settings', () => {
  const from = MAIN.indexOf('const cueCamera = new CueCamera({');
  let wired;
  let settings = {};
  vm.runInNewContext(MAIN.slice(from, MAIN.indexOf('\n});', from) + 4), {
    CueCamera: class { constructor(options) { wired = options; } }, app: {}, supportsEyeContact: true,
    send: () => {}, eyeContactView: () => ({}), eyeContact: {},
    store: { getSettings: () => settings, setSettings: (patch) => { settings = { ...settings, ...patch }; } },
  });
  assert.strictEqual(wired.windowsEnabled(), false);
  wired.saveWindowsEnabled(true);
  assert.strictEqual(wired.windowsEnabled(), true);
  wired.saveWindowsEnabled(false);
  assert.strictEqual(wired.windowsEnabled(), false);
});

test('cue asks for an older camera to be replaced when it starts', () => {
  const line = MAIN.split('\n').find((l) => /^\s*cueCamera\.refresh\(\{/.test(l));
  assert.ok(line, 'main.js asks about the camera at start');
  const asked = [];
  vm.runInNewContext(line, { cueCamera: { refresh: (options) => asked.push({ ...options }) } });
  assert.deepStrictEqual(asked, [{ replace: true }]);
});

// The part of createWindow that closes and starts eye contact, run as it is in main.js.
function startOfCue(cam, app, settings) {
  const from = MAIN.indexOf("win.once('close', () => {\n    eyeContact.setReading(false);");
  const end = MAIN.indexOf('\n  });', MAIN.indexOf('cueCamera.known().then(', from));
  assert.ok(from >= 0 && end > from, 'createWindow starts eye contact after cueCamera.known()');
  const listeners = {};
  const win = { once: (name, fn) => { listeners[name] = fn; }, isDestroyed: () => false };
  const context = {
    win, eyeContact: app, cueCamera: cam, savedSettings: { eyeContact: settings },
    store: { getSettings: () => ({ eyeContact: settings }) },
  };
  vm.createContext(context);
  vm.runInContext(MAIN.slice(from, end + 6), context);
  return { close: () => { listeners.close(); listeners.closed(); } };
}

async function starting(t, world) {
  const s = await session(t);
  const cam = camera(t, world, { resume: () => s.app.settings.enabled && s.app.startAfterStop() });
  s.app.virtualEnabled = () => cam.virtualEnabled;
  s.sinks = () => s.engines.map((e) => e.got.find((m) => m.cmd === 'start')?.sink);
  s.cam = cam;
  cam.refresh({ replace: true });
  s.window = startOfCue(cam, s.app, { ...s.wanted });
  return s;
}

test('start with eye contact on and the camera installed: no preview first, one engine', async (t) => {
  const world = macWorld(t, { state: 'installed', auto: false });
  const s = await starting(t, world);
  await sleep(1500);
  assert.strictEqual(s.engines.length, 0);
  (await world.take(null)).answer('installed');
  await s.started(1);
  await s.say(status());
  await sleep(500);
  assert.deepStrictEqual(s.sinks(), ['virtual']);
});

test('start with no answer about the camera: the preview after 5 seconds, the camera when it answers', async (t) => {
  const world = macWorld(t, { state: 'installed', auto: false });
  const t0 = Date.now();
  const s = await starting(t, world);
  await s.started(1);
  const waited = s.engines[0].booted - t0;
  assert.ok(waited >= 4800 && waited < 7000, `started after ${waited} ms`);
  await s.say(status());
  assert.deepStrictEqual(s.sinks(), ['preview']);
  (await world.take(null)).answer('installed');
  await s.started(2);
  assert.deepStrictEqual(s.sinks(), ['preview', 'virtual']);
});

test('closing the window during the wait starts nothing', async (t) => {
  const world = macWorld(t, { state: 'installed', auto: false });
  const s = await starting(t, world);
  await sleep(100);
  s.window.close();
  (await world.take(null)).answer('installed');
  await sleep(1500);
  assert.strictEqual(s.engines.length, 0);
});

test('closing the window before a silent camera check ends starts nothing either', async (t) => {
  const s = await starting(t, macWorld(t, { state: 'installed', auto: false }));
  s.window.close();
  await sleep(6000);
  assert.strictEqual(s.engines.length, 0);
});

// ---- what Settings draws -----------------------------------------------------

function settingsPage() {
  const elements = {};
  const element = () => {
    const classes = new Set(['hidden']);
    const listeners = {};
    return {
      dataset: {}, options: [], textContent: '', disabled: false, checked: false, value: '', selectedIndex: 0,
      classList: {
        toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); },
        contains: (c) => classes.has(c),
      },
      setAttribute: () => {}, querySelectorAll: () => [], replaceChildren() {},
      addEventListener: (name, fn) => { listeners[name] = fn; },
      fire: (name) => listeners[name](),
    };
  };
  const byId = (id) => (elements[id] ||= element());
  const clicks = [];
  let push;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer', 'eye-contact.js'), 'utf8'), {
    document: { getElementById: byId, querySelector: () => element(), addEventListener: () => {}, hidden: false },
    window: {
      addEventListener: () => {},
      cue: {
        eyeContactGet: async () => null, eyeContactReading: () => {}, on: (_name, fn) => { push = fn; },
        cueCameraChange: async (v) => { clicks.push(v); return null; },
      },
    },
    MutationObserver: class { observe() {} }, Option: class {},
  });
  const show = (cueCamera) => push({ settings: { enabled: false, camera: '', display: null, narrow: false }, cameras: [], displays: [], phase: 'off', virtual: 'unknown', advice: '', camera: '', cueCamera });
  return { byId, show, clicks };
}

test('Settings hides the control without a camera, and its button says what it will do', () => {
  const page = settingsPage();
  const box = page.byId('cue-camera-settings');
  const button = page.byId('cue-camera-action');
  const click = () => { button.fire('click'); return page.clicks.at(-1); };
  page.show(null);
  assert.ok(box.classList.contains('hidden'));
  for (const [state, installed, label, install] of [
    ['available', false, 'Install cue Camera', true],
    ['installed', true, 'Remove cue Camera', false],
    ['update', true, 'Update cue Camera', true],
    ['failed', false, 'Install cue Camera', true],
    ['failed', true, 'Remove cue Camera', false],
  ]) {
    page.show({ state, installed, busy: false });
    assert.ok(!box.classList.contains('hidden'));
    assert.strictEqual(button.textContent, label, state);
    assert.strictEqual(button.disabled, false, state);
    assert.strictEqual(click(), install, state);
  }
  for (const state of ['checking', 'installing', 'removing', 'needsRestart', 'moveToApplications']) {
    page.show({ state, installed: false, busy: false });
    assert.strictEqual(button.disabled, true, state);
    assert.ok(page.byId('cue-camera-status').textContent.length > 0, state);
  }
  page.show({ state: 'needsApproval', installed: false, busy: true });
  assert.strictEqual(button.disabled, true);
});

test('before macOS answers Settings says it is checking, and it is told of every change', async (t) => {
  const world = macWorld(t, { auto: false });
  const cam = camera(t, world);
  cam.refresh();
  shows(cam, 'checking', false);
  (await world.take(null)).answer('available');
  await settled(cam);
  cam.change(true);
  (await world.take(true)).answer('failed', 1);
  await settled(cam);
  assert.deepStrictEqual(cam.seen.map((v) => v.state), ['available', 'installing', 'failed']);
});

test('on a system without eye contact there is no camera control, whatever the package holds', async (t) => {
  const world = macWorld(t);
  const cam = camera(t, world, { supported: false });
  cam.refresh({ replace: true });
  cam.change(true);
  assert.strictEqual(cam.view, null);
  assert.deepStrictEqual(world.requests, []);
});

// ---- a Windows PC with several users ---------------------------------------
// Here cue's own PowerShell runs for real; only the cmdlets that read and change the PC are stand-ins.
const { execFile, spawnSync } = require('node:child_process');

const powershell = [process.env.CUE_TEST_POWERSHELL, realPlatform === 'win32' ? 'powershell.exe' : 'pwsh']
  .find((p) => p && spawnSync(p, ['-NoProfile', '-Command', 'exit 0']).status === 0);
const needsPowerShell = { skip: powershell ? false : 'no PowerShell here (set CUE_TEST_POWERSHELL)' };
const OTHER = 'S-1-5-21-1-2-3-1002';

const STUBS = `
function Get-ItemProperty { if ($env:PRETEND_OWNER) { [pscustomobject]@{ OwnerSid = $env:PRETEND_OWNER; SupportVersion = $env:PRETEND_VERSION } } }
function Get-PnpDevice { [pscustomobject]@{ Class = 'Camera'; FriendlyName = 'cue Camera' } }
function Get-AuthenticodeSignature { [pscustomobject]@{ Status = 'Valid'; SignerCertificate = [pscustomobject]@{ Subject = 'CN=cue' } } }
function Start-Process { Add-Content -LiteralPath $env:PRETEND_LOG -Value 'elevation'; [pscustomobject]@{ ExitCode = 0 } }
`;

function sharedPc(t, { owner, version }) {
  const world = winWorld(t, { saved: true });
  const log = path.join(temp(t), 'elevations');
  const registrations = [];
  const fake = execFake;
  execFake = (file, args, options, callback) => {
    const at = args.indexOf('-EncodedCommand');
    if (at < 0) {
      if (args[0] !== 'sid') registrations.push(args[0]);
      return fake(file, args, options, callback);
    }
    const script = STUBS + Buffer.from(args[at + 1], 'base64').toString('utf16le');
    return execFile(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { env: { ...options.env, PRETEND_OWNER: owner || '', PRETEND_VERSION: version || '', PRETEND_LOG: log } },
      (error, stdout, stderr) => callback(error, { stdout, stderr }));
  };
  world.elevations = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0);
  world.registrations = registrations;
  return world;
}

for (const [name, version] of [['older', '1.0.0'], ['current', require('../src/windows-camera-version')], ['unnumbered', '']]) {
  test(`Windows: another user's ${name} camera support is not ours`, needsPowerShell, async (t) => {
    const world = sharedPc(t, { owner: OTHER, version });
    const cam = await opened(camera(t, world), { replace: true });
    shows(cam, 'available', false);
    assert.ok(!cam.virtualEnabled);
    cam.change(true);
    await settled(cam);
    shows(cam, 'failed', false);
    assert.ok(!cam.virtualEnabled);
    assert.strictEqual(world.elevations(), 0, 'no elevation is asked for');
    assert.deepStrictEqual(world.registrations, []);
    const page = settingsPage();
    page.show(cam.view);
    assert.strictEqual(page.byId('cue-camera-status').textContent, 'Could not set up cue Camera.');
    assert.strictEqual(page.byId('cue-camera-action').textContent, 'Install cue Camera');
    await opened(cam);
    assert.strictEqual(cam.view.installed, false);
  });
}

test('Windows: with no support yet, the click asks for elevation once', needsPowerShell, async (t) => {
  const world = sharedPc(t, { owner: '' });
  const cam = await opened(camera(t, world));
  shows(cam, 'available', false);
  cam.change(true);
  await settled(cam);
  shows(cam, 'installed', true);
  assert.strictEqual(world.elevations(), 1);
});

test('Windows: our own older support is offered as an update and our own current one is installed', needsPowerShell, async (t) => {
  const world = sharedPc(t, { owner: SID, version: '1.0.0' });
  const cam = await opened(camera(t, world));
  shows(cam, 'update', true);
  assert.strictEqual(world.elevations(), 0);
  cam.change(true);
  await settled(cam);
  assert.strictEqual(world.elevations(), 1, 'the update runs the installer');
  shows(await opened(camera(t, sharedPc(t, { owner: SID, version: require('../src/windows-camera-version') }))), 'installed', true);
});
