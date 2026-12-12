// Owner decisions of Dec 12 2026, built in 0.2.23: D1 menu bar / tray icon "cue" with Show and Quit (hidden from
// screen shares on macOS, no Dock icon), D3 no balance = offer a plan (not Local by itself), the "Move to
// Applications" prompt on macOS. D4 is in test/answer-area-ui.test.js, D7 in test/publik-copy.test.js.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { readSource } = require('./source-text');

const main = readSource('main.js');
const preload = readSource('preload.js');
const renderer = readSource('renderer/renderer.js');
const tray = require('../src/tray');
const move = require('../src/move-to-applications');
const share = require('../scripts/build-mac-share');

function fakeElectron() {
  const calls = { images: [], template: 0, menu: null, tooltip: null, on: {}, popped: 0, setImage: [] };
  class Tray {
    constructor(image) { calls.images.push(image.file); }
    setToolTip(t) { calls.tooltip = t; }
    setContextMenu(m) { calls.menu = m; }
    on(ev, fn) { calls.on[ev] = fn; }
    popUpContextMenu() { calls.popped++; }
    setImage(image) { calls.setImage.push(image.file); }
    getBounds() { return { x: 1, y: 2, width: 3, height: 4 }; }
  }
  const nativeImage = { createFromPath: (file) => ({ file, setTemplateImage: (on) => { if (on) calls.template++; } }) };
  const Menu = { buildFromTemplate: (items) => ({ items }) };
  return { Tray, Menu, nativeImage, calls };
}

test('D1: the tray menu is Show and Quit, the tooltip is "cue", and both items do what they say', () => {
  const e = fakeElectron();
  let shown = 0, quit = 0;
  tray.createCueTray({ ...e, platform: 'win32', protect: true, onShow: () => shown++, onQuit: () => quit++, later: () => {} });
  const items = e.calls.menu.items;
  assert.deepEqual(items.map((i) => i.label || i.type), ['Show', 'separator', 'Quit']);
  items[0].click(); items[2].click();
  assert.equal(shown, 1); assert.equal(quit, 1);
  assert.equal(e.calls.tooltip, 'cue');
  e.calls.on.click(); // Windows: a left-click opens the same menu
  assert.equal(e.calls.popped, 1);
});

test('D1 macOS: a template image of the word "cue", hidden from screen shares when the window is protected', () => {
  for (const protect of [true, false]) {
    const e = fakeElectron();
    const sharing = [];
    const later = [];
    tray.createCueTray({ ...e, platform: 'darwin', protect, macShare: { setStatusItemSharing: (h) => { sharing.push(h); return 1; } }, onShow() {}, onQuit() {}, later: (fn) => later.push(fn) });
    assert.equal(path.basename(e.calls.images[0]), 'cueTemplate.png');
    assert.equal(e.calls.template, 1, 'a template image (macOS tints it)');
    later.forEach((fn) => fn()); // the second try, a moment later
    assert.deepEqual(sharing, protect ? [true, true] : [], `protect=${protect}`);
  }
  // No cue_share.node: no crash, the item simply shows (and the log says so).
  const e = fakeElectron(); const log = [];
  tray.createCueTray({ ...e, platform: 'darwin', protect: true, macShare: null, onShow() {}, onQuit() {}, log: (m) => log.push(m), later: () => {} });
  assert.ok(log.some((m) => /cue_share\.node missing/.test(m)));
});

test('D1 Windows and Linux: white on a dark taskbar or panel, black on a light one', () => {
  assert.equal(path.basename(tray.trayImagePath('win32', true)), 'cue-white.png');
  assert.equal(path.basename(tray.trayImagePath('win32', false)), 'cue-black.png');
  assert.equal(path.basename(tray.trayImagePath('linux', true)), 'cue-white@2x.png');
  assert.equal(tray.windowsTaskbarIsDark('    SystemUsesLightTheme    REG_DWORD    0x0'), true);
  assert.equal(tray.windowsTaskbarIsDark('    SystemUsesLightTheme    REG_DWORD    0x1'), false);
  assert.equal(tray.windowsTaskbarIsDark('ERROR: not found'), true, 'the default taskbar is dark');
  assert.equal(tray.linuxPanelIsDark({ desktop: 'ubuntu:GNOME', prefersDark: false }), true);
  // 0.2.23 draft check: the Xfce panel is dark under a light theme, so the text is white there.
  assert.equal(tray.linuxPanelIsDark({ desktop: 'XFCE', prefersDark: false }), true);
  assert.equal(tray.linuxPanelIsDark({ desktop: 'X-Cinnamon', prefersDark: false }), true);
  assert.equal(tray.linuxPanelIsDark({ desktop: '', prefersDark: false }), true);
  assert.equal(tray.linuxPanelIsDark({ desktop: 'KDE', prefersDark: false }), false, 'Plasma follows its colour scheme');
  assert.equal(tray.linuxPanelIsDark({ desktop: 'KDE', prefersDark: true }), true);
  const onLinux = fakeElectron();
  let shown = 0;
  tray.createCueTray({ ...onLinux, platform: 'linux', protect: true, onShow() { shown++; }, onQuit() {}, later: () => {} });
  onLinux.calls.on.click();
  assert.equal(shown, 1, 'Linux: a left-click shows cue');
  assert.equal(onLinux.calls.popped, 0, 'Linux has no popUpContextMenu');
  const e = fakeElectron();
  const t = tray.createCueTray({ ...e, platform: 'win32', protect: true, darkPanel: true, onShow() {}, onQuit() {}, later: () => {} });
  t.setDarkPanel(false);
  assert.equal(path.basename(e.calls.setImage[0]), 'cue-black.png');
});

test('D1: the glyph files are in the app (src/** is packed) at their sizes', () => {
  const size = (f) => { const b = fs.readFileSync(path.join(tray.TRAY_DIR, f)); assert.equal(b.toString('latin1', 1, 4), 'PNG'); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };
  assert.deepEqual(size('cue-white.png'), [16, 16]);
  assert.deepEqual(size('cue-white@2x.png'), [32, 32]);
  assert.deepEqual(size('cue-black.png'), [16, 16]);
  assert.deepEqual(size('cue-black@2x.png'), [32, 32]);
  assert.equal(size('cueTemplate.png')[1], 16);
  assert.equal(size('cueTemplate@2x.png')[1], 32);
  assert.ok(require('../electron-builder.cjs').files.includes('src/**/*'));
});

test('D1 wiring: tray after the window, the window\'s protection rule, Show opens the panel, no Dock icon', () => {
  assert.match(main, /createWindow\(\);\n\s+registerShortcuts\(\);\n\s+startupChecks\(\);\n\s+createTrayOnce\(\);/);
  assert.match(main, /protect: !process\.env\.CUE_NO_PROTECT,/);
  assert.match(main, /onQuit: \(\) => app\.quit\(\),/);
  assert.match(main, /function showFromTray\(\) \{[\s\S]*?win\.show\(\);\n\s+win\.focus\(\);\n\s+send\('panel:show', \{\}\);/);
  assert.match(main, /path\.join\(process\.resourcesPath \|\| '', 'cue-share', 'cue_share\.node'\)/);
  assert.ok(preload.includes("'panel:show'"));
  assert.match(renderer, /cue\.on\('panel:show', \(\) => \{ if \(\$\('#panel-wrap'\)\.classList\.contains\('collapsed'\)\) toggleHide\(\); \}\);/);
  assert.equal(require('../electron-builder.cjs').mac.extendInfo.LSUIElement, true);
});

test('D1 cue_share.node: one clang call per slice, both CPU types in the universal app', () => {
  const args = share.clangArgs(['arm64'], '/o/cue_share.node');
  assert.deepEqual(args.slice(0, 7), ['-bundle', '-undefined', 'dynamic_lookup', '-fobjc-arc', '-O2', '-framework', 'AppKit']);
  assert.ok(args.includes('-arch') && args[args.indexOf('-arch') + 1] === 'arm64');
  assert.ok(args.includes('-mmacosx-version-min=11.0'));
  assert.ok(share.clangArgs(['x64'], '/o/x').includes('-mmacosx-version-min=10.15'));
  assert.ok(share.clangArgs(['arm64', 'x64'], '/o/x').includes('-mmacosx-version-min=10.15'));
  assert.throws(() => share.clangArgs(['ia32'], '/o/x'), /no macOS slice/);
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cue-share-'));
  assert.throws(() => share.checkUniversalMacShare(dir, { readArchitectures: () => [] }), /missing/);
  fs.writeFileSync(path.join(dir, share.FILE_NAME), 'x');
  assert.throws(() => share.checkUniversalMacShare(dir, { readArchitectures: () => ['arm64'] }), /not x86_64/);
  assert.deepEqual(share.checkUniversalMacShare(dir, { readArchitectures: () => ['x86_64', 'arm64'] }), ['x86_64', 'arm64']);
  const src = fs.readFileSync(share.SOURCE, 'utf8');
  assert.match(src, /setSharingType:\(hidden \? NSWindowSharingNone : NSWindowSharingReadOnly\)/);
  assert.match(src, /StatusBarWindow/);
});

function fakeMac({ inApplications = false, isPackaged = true, response = 0, moveResult = true, moveThrows = null } = {}) {
  const log = { dialogs: [], moves: 0 };
  const app = {
    isPackaged,
    isInApplicationsFolder: () => inApplications,
    focus: () => {},
    moveToApplicationsFolder: () => { log.moves++; if (moveThrows) throw new Error(moveThrows); return moveResult; },
  };
  const dialog = { showMessageBox: async (opts) => { log.dialogs.push(opts); return { response: log.dialogs.length === 1 ? response : 0 }; } };
  return { app, dialog, log };
}

test('Move to Applications: offered once per start outside Applications; Move moves, Not now does nothing', async () => {
  let f = fakeMac();
  assert.equal(await move.offerMoveToApplications({ app: f.app, dialog: f.dialog, platform: 'darwin', env: {} }), true);
  assert.equal(f.log.dialogs.length, 1);
  assert.deepEqual(f.log.dialogs[0].buttons, ['Move to Applications', 'Not now']);
  assert.equal(f.log.dialogs[0].cancelId, 1);
  assert.match(f.log.dialogs[0].detail, /Your sign-in stays\./);
  assert.equal(f.log.moves, 1);

  f = fakeMac({ response: 1 });
  assert.equal(await move.offerMoveToApplications({ app: f.app, dialog: f.dialog, platform: 'darwin', env: {} }), false);
  assert.equal(f.log.moves, 0, 'Not now: no move');

  f = fakeMac({ moveThrows: 'disk full' });
  assert.equal(await move.offerMoveToApplications({ app: f.app, dialog: f.dialog, platform: 'darwin', env: {} }), false);
  assert.equal(f.log.dialogs.length, 2, 'a failed move says so and names the Finder way');
  assert.match(f.log.dialogs[1].detail, /drag cue into the Applications folder in Finder/);
});

test('Move to Applications: never in Applications, from source, off macOS, or in a build check, CI or test run', async () => {
  for (const [opts, env, platform] of [
    [{ inApplications: true }, {}, 'darwin'],
    [{ isPackaged: false }, {}, 'darwin'],
    [{}, {}, 'win32'],
    [{}, { PUBLIK_SELF_TEST: '1' }, 'darwin'],
    [{}, { CI: 'true' }, 'darwin'],
    [{}, { CUE_NO_MOVE_PROMPT: '1' }, 'darwin'],
  ]) {
    const f = fakeMac(opts);
    assert.equal(await move.offerMoveToApplications({ app: f.app, dialog: f.dialog, platform, env }), false);
    assert.equal(f.log.dialogs.length, 0, JSON.stringify({ opts, env, platform }));
  }
});

test('Move to Applications wiring: after the update check (the proof never sees it), before the sign-in gate', () => {
  const ready = main.slice(main.indexOf('app.whenReady().then(async () => {'));
  const hook = ready.indexOf('if (updates.testHook) return;');
  const offer = ready.indexOf("if (isMac && await offerMoveToApplications({ app, dialog, log: (msg) => console.log('[cue]', msg) })) return;");
  const gate = ready.indexOf('await publikModule.ensureSignedIn(gateUI)');
  assert.ok(hook > -1 && offer > hook && gate > offer, 'order: update test hook, move offer, gate');
});

test('D3: no balance opens the plan page at once, names the 7-day free trial and no amount, at most once in 10 minutes', () => {
  const text = /const PLAN_OFFER_TEXT = '([^']+)';/.exec(main)[1];
  assert.match(text, /7-day free trial/);
  assert.doesNotMatch(text, /\$|\d+(\.\d+)? ?(USD|dollars?)/i);
  const ctx = {};
  vm.runInNewContext(`${/const PLAN_OFFER_QUIET_MS = [^\n]+/.exec(main)[0]}\n${/function shouldOfferPlan\([\s\S]*?\n\}/.exec(main)[0]}\nthis.f = shouldOfferPlan;`, ctx);
  const now = 1e12;
  assert.equal(ctx.f(now, { open: false, lastAt: 0 }), true, 'the first time');
  assert.equal(ctx.f(now, { open: true, lastAt: 0 }), false, 'never two at once');
  assert.equal(ctx.f(now, { open: false, lastAt: now - 60e3 }), false, 'closed a minute ago: the hint only');
  assert.equal(ctx.f(now, { open: false, lastAt: now - 11 * 60e3 }), true, 'later: again');
  // The 402 action carries the flag; main routes it to offerPlanNow; transcription keeps its hint for after the close.
  const publikUi = require('../src/publik-ui');
  assert.equal(publikUi.describeGatewayError({ status: 402, body: { type: 'insufficient_credit', claim_state: 'claimed', top_up_url: 'https://publikhq.com/wallet/add' } }).action.offerPlan, true);
  assert.equal(publikUi.describeGatewayError({ status: 402, body: { type: 'model_requires_claim', top_up_url: 'https://publikhq.com/claim/X' } }).action.offerPlan, undefined);
  assert.match(main, /if \(action\.kind === 'link' && action\.offerPlan\) \{ offerPlanNow\(\{ restoreStatus \}\)\.catch\(\(\) => \{\}\); return; \}/);
  assert.match(main, /publikHandleErrorAction\(err\.action, \{ restoreStatus: stopped \}\)/);
  // An answer's 402 also gets its hint and link back after the close (0.2.23 draft check, Windows: the link
  // was gone), and the status line shows the action as a button.
  assert.match(main, /send\('llm:error', \{ message, action \}\);\n[^\n]*\n[^\n]*\n\s*if \(action\) publikHandleErrorAction\(action, \{ restoreStatus: \{ message, action \} \}\);/);
  assert.match(renderer, /cue\.on\('status', \(\{ message, action \}\) => \{[\s\S]{0,300}showStatus\(message, action && action\.kind \? publikActionButton\(action\) : undefined\);/);
  // Only the embedded plan page opens by itself (never the browser), and the close brings back the hint.
  const offer = /async function offerPlanNow\([\s\S]*?\n\}/.exec(main)[0];
  assert.match(offer, /insideUrlFor\(key, `\$\{PUBLIK_PAGE_ORIGIN\}\/wallet\/add`\)/);
  assert.doesNotMatch(offer, /openExternal/);
  assert.match(offer, /if \(restoreStatus\) send\('status', restoreStatus\);/);
  // Auto never switches to Local by itself; Local stays a choice by hand (the hint names it).
  assert.doesNotMatch(main, /sttProvider: 'local'[^\n]*402|402[^\n]*sttProvider: 'local'/);
  assert.match(main, /function localSttHint\(\)/);
});
