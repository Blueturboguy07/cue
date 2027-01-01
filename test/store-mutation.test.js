// Settings store rules taken from the comments in src/store.js, from
// normalizeBaseUrl's contract and from docs/eye-contact/APP.md.
// store.js needs electron for app.getPath, stubbed as in store-publik.test.js.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const load = Module._load;

function open(dir) {
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return { app: { getPath: () => dir } };
    return load.call(this, request, parent, isMain);
  };
  delete require.cache[require.resolve('../src/store')];
  delete require.cache[require.resolve('../src/settings-store-core')];
  const store = require('../src/store');
  Module._load = load;
  return store;
}

function profile(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-store-m-'));
  if (contents !== undefined) fs.writeFileSync(path.join(dir, 'cue-data.json'), JSON.stringify(contents));
  return { dir, store: open(dir) };
}

const BUILD = { available: true, appToken: 'pat_cue_x', disclosureVersion: 1 };

test('a fresh profile has seen, accepted and switched on nothing', () => {
  const s = profile().store.getSettings();
  assert.equal(s.smart, false);
  assert.equal(s.localWhisper.threads, 0);
  assert.equal(s.meetingAudio, process.platform !== 'darwin', 'opt-in on macOS only');
  assert.equal(s.slides.enabled, false, 'slide tracking is opt-in');
  assert.equal(s.eyeContact.enabled, false, 'eye contact is off for a fresh profile');
  assert.equal(s.eyeContact.narrow, false);
  const { starterMicros, balanceAt, disclosureAccepted, defaultApplied, revoked, disconnected, cardShown } = s.publik;
  assert.deepEqual(
    { starterMicros, balanceAt, disclosureAccepted, defaultApplied, revoked, disconnected, cardShown },
    { starterMicros: 0, balanceAt: 0, disclosureAccepted: 0, defaultApplied: false, revoked: false, disconnected: false, cardShown: false },
  );
});

test('a profile saved with the older strength slider at 0 reads as off', () => {
  const { store } = profile({ eyeContact: { enabled: true, strength: 0 } });
  assert.equal(store.getSettings().eyeContact.enabled, false);
});

test('the response rules are cut to 2000 characters, other long text is not', () => {
  const { dir, store } = profile();
  const long = 'r'.repeat(5000);
  store.setSettings({ aiRules: long, resumeText: long });
  for (const s of [store.getSettings(), open(dir).getSettings()]) {
    assert.equal(s.aiRules, long.slice(0, 2000));
    assert.equal(s.resumeText, long);
  }
});

test('saved text and window position come back as they were', () => {
  const { dir, store } = profile();
  store.setSettings({ provider: 'anthropic', windowX: 10, windowY: 20, smart: true });
  const s = open(dir).getSettings();
  assert.equal(s.provider, 'anthropic');
  assert.equal(s.windowX, 10);
  assert.equal(s.windowY, 20);
  assert.equal(s.smart, true);
});

test('a saved base URL loses its trailing slashes', () => {
  const { dir, store } = profile();
  store.setSettings({ baseUrl: 'https://example.test/v1///' });
  assert.equal(open(dir).getSettings().baseUrl, 'https://example.test/v1');
});

test('lastSaveError is the failure of the last save, and null again after a good one', (t) => {
  const { dir, store } = profile();
  store.getSettings();
  const errors = t.mock.method(console, 'error', () => {});
  fs.rmSync(dir, { recursive: true });
  fs.writeFileSync(dir, 'a file where the folder should be');
  store.setSettings({ smart: true });
  assert.ok(store.lastSaveError() instanceof Error);
  assert.ok(errors.mock.callCount() > 0);
  fs.rmSync(dir);
  fs.mkdirSync(dir);
  store.setSettings({ smart: false });
  assert.equal(store.lastSaveError(), null);
});

test('publik replaces a provider that does not work: custom without a URL, or a keyless one', () => {
  for (const contents of [{ provider: 'custom' }, { provider: 'openai', baseUrl: 'https://left.over.test/v1' }]) {
    const { store } = profile(contents);
    assert.equal(store.applyPublikDefault(BUILD), true, JSON.stringify(contents));
    assert.equal(store.getSettings().provider, 'publik');
  }
});

test('what the renderer gets is the same object minus the publik key', () => {
  const { store } = profile();
  const s = { provider: 'openai', apiKeys: { openai: 'mine', publik: 'secret' }, publik: { keyId: 'k' } };
  assert.deepEqual(store.redactForRenderer(s), { provider: 'openai', apiKeys: { openai: 'mine', publik: '' }, publik: { keyId: 'k', connected: true } });
  assert.equal(store.redactForRenderer({ apiKeys: { openai: 'mine', publik: '' } }).publik.connected, false);
});

// Everything a window can send crosses structured clone, so that is what goes through it here.
const plainObject = (v) => Object.prototype.toString.call(v) === '[object Object]';
const withProps = (base, props) => Object.assign(base, props);
const VALUES = [
  ['undefined', undefined], ['null', null], ['true', true], ['false', false],
  ['0', 0], ['-0', -0], ['1', 1], ['NaN', NaN], ['Infinity', Infinity], ['a BigInt', 10n],
  ['an empty string', ''], ['a string', 'pk_live_forged'], ['a JSON string', '{"publik":""}'],
  ['an empty array', []], ['an array', ['x']], ['an array with named keys', withProps([], { publik: 'forged', openai: 'forged' })],
  ['a Date', new Date(0)], ['a RegExp', /publik/], ['a Map', new Map([['publik', 'forged']])], ['a Set', new Set(['publik'])],
  ['bytes', new Uint8Array([1, 2])], ['an ArrayBuffer', new ArrayBuffer(4)], ['an Error', new Error('x')],
  ['a boxed string', new String('forged')], ['a boxed number', new Number(0)], ['a boxed false', new Boolean(false)],
  ['an empty object', {}],
  ['publik empty', { publik: '' }], ['publik null', { publik: null }], ['publik undefined', { publik: undefined }],
  ['publik 0', { publik: 0 }], ['publik false', { publik: false }], ['publik an object', { publik: {} }],
  ['publik a key', { publik: 'pk_live_forged' }],
  ['__proto__', JSON.parse('{"__proto__":{"publik":"forged"}}')],
  ['constructor', { constructor: null }], ['nested apiKeys', { apiKeys: { publik: '' } }],
  ['a dotted name', { 'apiKeys.publik': '' }],
];

function saved() {
  const { dir, store } = profile();
  store.setSettings({ apiKeys: { openai: 'sk-mine', anthropic: 'ant-mine' } });
  store.setPublik({ apiKey: 'pk_live_kept' });
  return { dir, store };
}

// The way a patch from the window is wired: cloned across, stripped, saved. A refused save is fine.
function fromWindow(store, patch) {
  try { store.setSettings(store.stripRendererPatch(structuredClone(patch))); } catch {}
}

function check(patch, what, othersToo) {
  const { dir, store } = saved();
  const before = structuredClone(store.getSettings().apiKeys);
  fromWindow(store, patch);
  for (const [when, now] of [['at once', store], ['after a restart', open(dir)]]) {
    const keys = now.getSettings().apiKeys;
    assert.equal(keys?.publik, 'pk_live_kept', `${what}, ${when}: the publik key`);
    if (othersToo) assert.deepEqual(keys, before, `${what}, ${when}: every saved key`);
  }
}

test('a settings patch from the window never changes or removes the publik key: apiKeys of every kind', () => {
  const wrong = [];
  for (const [what, apiKeys] of VALUES) {
    try { check({ apiKeys }, `apiKeys ${what}`, !plainObject(apiKeys)); } catch (e) { wrong.push(e.message.split('\n')[0]); }
  }
  assert.deepEqual(wrong, []);
});

test('a settings patch from the window never changes or removes the publik key: the patch itself of every kind', () => {
  for (const [what, patch] of VALUES) check(patch, `patch ${what}`, !plainObject(patch?.apiKeys));
});

test('a settings patch from the window never changes or removes the publik key: other fields of every kind', () => {
  for (const field of ['publik', 'provider', 'models', 'apiKey', '__proto__']) {
    for (const [what, value] of VALUES) check({ [field]: value }, `${field} ${what}`, true);
  }
});

test('a plain apiKeys object still changes the other keys it names', () => {
  const { store } = saved();
  fromWindow(store, { apiKeys: { openai: 'sk-new', publik: '' } });
  assert.deepEqual([store.getSettings().apiKeys.openai, store.getSettings().apiKeys.anthropic, store.getSettings().apiKeys.publik], ['sk-new', 'ant-mine', 'pk_live_kept']);
});

test('slide consent works as the first call after a launch', () => {
  const { dir, store } = profile();
  store.setSlidesConsent('a', 'granted');
  store.setSlidesConsent('b', 'denied');
  assert.equal(open(dir).getSlidesConsent('a'), 'granted');
  open(dir).clearSlidesConsent('a');
  assert.equal(open(dir).getSlidesConsent('a'), undefined, 'the cleared consent stays cleared');
  assert.equal(open(dir).getSlidesConsent('b'), 'denied');
});

test('clearing consent where the saved list is broken does nothing', () => {
  const { store } = profile({ applinkSlidesConsent: null });
  assert.doesNotThrow(() => store.clearSlidesConsent('a'));
});

test('a new install has not seen the feedback step, and once seen it stays seen', (t) => {
  const { dir, store } = profile();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.strictEqual(store.getSettings().feedbackStepSeen, false);
  store.setSettings(store.stripRendererPatch({ feedbackStepSeen: true }));
  assert.strictEqual(open(dir).getSettings().feedbackStepSeen, true);
});
