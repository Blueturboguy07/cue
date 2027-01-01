// cue Camera in the release: the provisioning profile check, the app that is signed without a profile, and the
// checksums of what is downloaded for it. Written from the rules of the release, run as the real scripts.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SIGNING = path.join(ROOT, 'scripts', 'mac-release-signing.sh');
const TEAM = 'R5R3ZS54LV';
const APP = 'com.cue.overlay';
const CERT = Buffer.from('the signing certificate of the release Mac');
const FINGERPRINT = createHash('sha1').update(CERT).digest('hex').toUpperCase();
const mac = process.platform === 'darwin';
const onMac = { skip: mac ? false : 'the signing tools are macOS only' };

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-rel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function bash(script, env = {}) {
  return spawnSync('bash', ['-c', `set -euo pipefail
die() { printf 'STOP: %s\\n' "$*" >&2; exit 1; }
say() { printf '%s\\n' "$*"; }
ROOT=${JSON.stringify(ROOT)} TEAM=${TEAM} BUNDLE_ID=${APP} SIGN_CERT=${FINGERPRINT}
ENT="$ROOT/build-resources/entitlements.mac.plist"
source ${JSON.stringify(SIGNING)}
${script}`], { encoding: 'utf8', env: { ...process.env, ...env } });
}

// ---- the profile -----------------------------------------------------------

function plist(value) {
  const xml = (v) => {
    if (Buffer.isBuffer(v)) return `<data>${v.toString('base64')}</data>`;
    if (v instanceof Date) return `<date>${v.toISOString().slice(0, 19)}Z</date>`;
    if (Array.isArray(v)) return `<array>${v.map(xml).join('')}</array>`;
    if (typeof v === 'boolean') return v ? '<true/>' : '<false/>';
    if (typeof v === 'string') return `<string>${v}</string>`;
    return `<dict>${Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `<key>${k}</key>${xml(x)}`).join('')}</dict>`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0">${xml(value)}</plist>`;
}

function profile(change = () => {}) {
  const p = {
    ExpirationDate: new Date(Date.now() + 86400e3),
    TeamIdentifier: [TEAM],
    ApplicationIdentifierPrefix: [TEAM],
    Platform: ['OSX'],
    ProvisionsAllDevices: true,
    DeveloperCertificates: [CERT],
    Entitlements: {
      'com.apple.application-identifier': `${TEAM}.${APP}`,
      'com.apple.developer.team-identifier': TEAM,
      'com.apple.developer.system-extension.install': true,
    },
  };
  change(p, p.Entitlements);
  return p;
}

function validate(t, contents) {
  const dir = temp(t);
  const file = path.join(dir, 'profile.plist');
  const out = path.join(dir, 'host.plist');
  fs.writeFileSync(file, plist(contents));
  const r = bash(`validate_camera_profile ${JSON.stringify(file)} ${JSON.stringify(out)}`);
  return { ...r, out, wrote: fs.existsSync(out) };
}

test('a right profile is accepted and gives the app the System Extension right', onMac, (t) => {
  const r = validate(t, profile((p) => { p.DeveloperCertificates = [Buffer.from('an older one'), CERT]; }));
  assert.strictEqual(r.status, 0, r.stderr);
  const host = fs.readFileSync(r.out, 'utf8');
  assert.match(host, /com\.apple\.developer\.system-extension\.install/);
  assert.match(host, new RegExp(`${TEAM}\\.${APP.replaceAll('.', '\\.')}<`));
});

for (const [name, change, reason] of [
  ['expired', (p) => { p.ExpirationDate = new Date(Date.now() - 60e3); }, /expired/],
  ['of another team', (p, e) => { p.TeamIdentifier = ['ABCDE12345']; e['com.apple.developer.team-identifier'] = 'ABCDE12345'; }, /team/],
  ['claiming another team', (p, e) => { e['com.apple.developer.team-identifier'] = 'ABCDE12345'; }, /team/],
  ['listing another team', (p) => { p.TeamIdentifier = ['ABCDE12345']; }, /team/],
  ['for another app', (p, e) => { e['com.apple.application-identifier'] = `${TEAM}.com.cue.other`; }, /App ID/],
  ['for an app with a longer name', (p, e) => { e['com.apple.application-identifier'] = `${TEAM}.${APP}.camera`; }, /App ID/],
  ['with a wildcard', (p, e) => { e['com.apple.application-identifier'] = `${TEAM}.*`; }, /App ID/],
  ['with another prefix', (p, e) => { e['com.apple.application-identifier'] = `ABCDE12345.${APP}`; }, /App ID/],
  ['without the System Extension right', (p, e) => { delete e['com.apple.developer.system-extension.install']; }, /System Extension/],
  ['with the System Extension right off', (p, e) => { e['com.apple.developer.system-extension.install'] = false; }, /System Extension/],
  ['for another certificate', (p) => { p.DeveloperCertificates = [Buffer.from('someone else')]; }, /certificate/],
  ['with no certificate', (p) => { delete p.DeveloperCertificates; }, /certificate/],
  ['for iOS', (p) => { p.Platform = ['iOS']; }, /Developer ID/],
  ['for some devices only', (p) => { delete p.ProvisionsAllDevices; }, /Developer ID/],
  ['without an expiry date', (p) => { delete p.ExpirationDate; }, /metadata/],
]) {
  test(`a profile ${name} stops the release and says why`, onMac, (t) => {
    const r = validate(t, profile(change));
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stderr, /STOP/);
    assert.match(r.stderr, reason);
    assert.strictEqual(r.wrote, false);
  });
}

const prepare = (t, file) => {
  const work = path.join(temp(t), 'work');
  return { ...bash('prepare_camera_profile "$SOURCE" "$WORK_DIR"', { SOURCE: file, WORK_DIR: work }), work };
};

test('a right-looking profile that Apple did not sign is refused', onMac, (t) => {
  const dir = temp(t);
  const at = (name) => path.join(dir, name);
  fs.writeFileSync(at('p.plist'), plist(profile()));
  const openssl = (...args) => {
    const r = spawnSync('/usr/bin/openssl', args, { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
  };
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Apple Root CA', '-keyout', at('k.pem'), '-out', at('c.pem'));
  openssl('cms', '-sign', '-binary', '-nodetach', '-outform', 'DER', '-in', at('p.plist'), '-signer', at('c.pem'), '-inkey', at('k.pem'), '-out', at('forged'));
  for (const file of [at('forged'), at('p.plist')]) {
    const r = prepare(t, file);
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stderr, /STOP.*signature/);
  }
});

test('a profile that is not there stops with its path', onMac, (t) => {
  const r = prepare(t, path.join(temp(t), 'no-such-profile'));
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /STOP: cannot read camera profile: .*no-such-profile/);
});

// Read only, in place: the profiles of other installed apps are genuine ones. Current means that neither the
// profile nor the certificate Apple signed it with has run out.
const genuine = (() => {
  if (!mac) return [];
  const found = [];
  const signer = path.join(os.tmpdir(), `cue-signer-${process.pid}.pem`);
  for (const app of fs.readdirSync('/Applications')) {
    const file = path.join('/Applications', app, 'Contents', 'embedded.provisionprofile');
    fs.rmSync(signer, { force: true });
    const r = spawnSync('/usr/bin/openssl', ['cms', '-verify', '-noverify', '-inform', 'DER', '-in', file, '-signer', signer], { encoding: 'utf8' });
    const end = /<key>ExpirationDate<\/key>\s*<date>([^<]+)</.exec(r.stdout || '');
    if (!end || !(new Date(end[1]) > new Date()) || r.stdout.includes(`.${APP}<`)) continue;
    if (spawnSync('/usr/bin/openssl', ['x509', '-in', signer, '-noout', '-checkend', '0']).status === 0) found.push(file);
  }
  fs.rmSync(signer, { force: true });
  return found;
})();

test('a current profile that Apple signed passes the signature step and is refused for what it is', {
  skip: genuine.length ? false : 'no app in /Applications has a current provisioning profile',
}, (t) => {
  for (const file of genuine) {
    const r = prepare(t, file);
    assert.notStrictEqual(r.status, 0, file);
    assert.doesNotMatch(r.stderr, /signature|not signed by Apple/, file);
    assert.match(r.stderr, /STOP: cue Camera provisioning profile (must|does not)/, file);
  }
});

// ---- the app with no profile -------------------------------------------------

test('with no profile the signed app has no camera extension, addon, profile or System Extension right', onMac, (t) => {
  const dir = temp(t);
  const app = path.join(dir, 'cue.app');
  const contents = path.join(app, 'Contents');
  const resources = path.join(contents, 'Resources');
  const extension = path.join(contents, 'Library', 'SystemExtensions', 'com.cue.overlay.camera.systemextension');
  const binary = (file) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.copyFileSync('/usr/bin/true', file); fs.chmodSync(file, 0o755); };
  binary(path.join(contents, 'MacOS', 'cue'));
  binary(path.join(resources, 'eye-contact', 'cue-eye'));
  binary(path.join(resources, 'cue-camera-activation.node'));
  binary(path.join(extension, 'Contents', 'MacOS', 'com.cue.overlay.camera'));
  fs.writeFileSync(path.join(contents, 'embedded.provisionprofile'), 'stale');
  fs.writeFileSync(path.join(contents, 'Info.plist'), plist({ CFBundleExecutable: 'cue', CFBundleIdentifier: APP, CFBundlePackageType: 'APPL' }));
  const r = bash(`WORK=${JSON.stringify(dir)}; sign_app ${JSON.stringify(app)} - ""`);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(extension), 'no camera extension');
  assert.ok(!fs.existsSync(path.join(resources, 'cue-camera-activation.node')), 'no camera addon');
  assert.ok(!fs.existsSync(path.join(contents, 'embedded.provisionprofile')), 'no profile');
  const rights = (file) => spawnSync('codesign', ['-d', '--entitlements', '-', '--xml', file], { encoding: 'utf8' }).stdout;
  for (const file of [app, path.join(resources, 'eye-contact', 'cue-eye')]) {
    assert.doesNotMatch(rights(file), /system-extension/);
  }
  assert.match(rights(path.join(resources, 'eye-contact', 'cue-eye')), /com\.apple\.security\.device\.camera/);
});

// ---- checksums ---------------------------------------------------------------

// The real staging script, with a download that brings the wrong bytes and a cargo that only says it ran.
function stage(t, { platform, args = [], cached = null }) {
  const dir = temp(t);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const script = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}`, { mode: 0o755 });
  script('curl', 'out=""; while [ $# -gt 1 ]; do [ "$1" = -o ] && out="$2"; shift; done; echo "$1" >>"$SEEN"; printf wrong >"$out"\n');
  for (const tool of ['cargo', 'tar', 'lipo']) script(tool, 'echo ran >>"$BUILT"\n');
  const downloads = path.join(dir, '.cache', 'eye-contact', 'downloads');
  fs.mkdirSync(downloads, { recursive: true });
  if (cached) fs.writeFileSync(path.join(downloads, cached), 'also wrong');
  fs.writeFileSync(path.join(dir, 'os.js'), `Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });`);
  const r = spawnSync(process.execPath, ['-r', path.join(dir, 'os.js'), path.join(ROOT, 'scripts', 'stage-eye-contact.js'), ...args], {
    cwd: dir, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SEEN: path.join(dir, 'seen'), BUILT: path.join(dir, 'built'), CUE_EYE_STAGE: path.join(dir, 'stage'), SystemRoot: dir },
  });
  const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : '');
  return { ...r, seen: read('seen').trim().split('\n'), built: read('built'), staged: fs.existsSync(path.join(dir, 'stage')), left: fs.readdirSync(downloads) };
}

const headers = /headers\/dist\/v[\d.]+\/node-v[\d.]+-headers\.tar\.gz$/;
for (const [name, options, url] of [
  ['the Electron headers', { platform: 'darwin', args: ['--camera'] }, headers],
  ['the macOS engine library', { platform: 'darwin' }, /onnxruntime-osx-universal2-[\d.]+\.tgz$/],
  ['the Windows engine library', { platform: 'win32' }, /onnxruntime\.directml\.[\d.]+\.nupkg$/],
]) {
  test(`staging stops, with a clear message, when ${name} does not match the pinned checksum`, { skip: process.platform === 'win32' && 'uses shell stand-ins' }, (t) => {
    const r = stage(t, options);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.strictEqual(r.seen.length, 1, 'nothing more is fetched');
    assert.match(r.seen[0], url);
    assert.ok(r.stderr.includes(`SHA-256 mismatch for ${r.seen[0]}`), r.stderr);
    assert.strictEqual(r.built, '', 'nothing is unpacked or built');
    assert.strictEqual(r.staged, false);
    assert.deepStrictEqual(r.left, [], 'the wrong file is not kept');
  });
}

test('staging does not trust an earlier download with the wrong checksum', { skip: process.platform === 'win32' && 'uses shell stand-ins' }, (t) => {
  const first = stage(t, { platform: 'darwin', args: ['--camera'] });
  const r = stage(t, { platform: 'darwin', args: ['--camera'], cached: path.basename(first.seen[0]) });
  assert.strictEqual(r.status, 1);
  assert.match(r.seen[0], headers);
  assert.match(r.stderr, /SHA-256 mismatch/);
  assert.strictEqual(r.built, '');
});
