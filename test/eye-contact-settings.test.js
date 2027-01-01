'use strict';
// What is saved for eye contact (docs/eye-contact/APP.md, EC-14) and where the engine is looked for.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeEyeContact, locateHelper } = require('../src/eye-contact');

test('the switch, camera, display and answer width are kept', () => {
  const saved = { enabled: true, camera: 'cam-7', display: 3, narrow: true };
  assert.deepEqual(normalizeEyeContact(saved), saved);
  assert.deepEqual(normalizeEyeContact({ ...saved, display: 0, gaze: [1, 2] }), { ...saved, display: 0 });
});

test('nothing saved reads as off', () => {
  for (const value of [undefined, null, {}]) {
    assert.deepEqual(normalizeEyeContact(value), { enabled: false, camera: '', display: null, narrow: false });
  }
});

test('EC-14 on exactly when enabled is true and the old strength is not a finite number <= 0', () => {
  for (const enabled of [true, false, 'true', 1, undefined]) {
    for (const strength of [undefined, null, '0', NaN, -Infinity, -1, -0.001, 0, 0.001, 0.5, 1]) {
      const off = Number.isFinite(strength) && strength <= 0;
      assert.equal(normalizeEyeContact({ enabled, strength }).enabled, enabled === true && !off, `${String(enabled)} ${String(strength)}`);
    }
  }
});

test('from source: release, then debug, unless CUE_EYE_HELPER names the engine', () => {
  const appPath = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-app-'));
  process.on('exit', () => fs.rmSync(appPath, { recursive: true, force: true }));
  for (const [platform, name] of [['darwin', 'cue-eye'], ['win32', 'cue-eye.exe']]) {
    const at = (profile) => path.join(appPath, 'native', 'eye-contact', 'target', profile, name);
    const find = (env = {}) => locateHelper({ packaged: false, resourcesPath: '/res', appPath, platform, env });
    assert.equal(find(), undefined);
    for (const profile of ['debug', 'release']) {
      fs.mkdirSync(path.dirname(at(profile)), { recursive: true });
      fs.writeFileSync(at(profile), '');
      assert.equal(find(), at(profile));
    }
    assert.equal(find({ CUE_EYE_HELPER: '/somewhere/fake' }), '/somewhere/fake');
    assert.equal(
      locateHelper({ packaged: true, resourcesPath: '/res', appPath, platform, env: { CUE_EYE_HELPER: '/somewhere/fake' } }),
      path.join('/res', 'eye-contact', name),
      'a packaged app uses its own engine',
    );
  }
});
