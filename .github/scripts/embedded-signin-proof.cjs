// Embedded sign-in proof (macOS runner): the PUBLIC cue release, downloaded from GitHub, started as it ships.
// The proof presses "Sign in with publik" in the gate window and signs in with a code from email, all inside
// cue's own sheet, against production publik. It checks: the publik page is in a cue window, the paywall rules,
// no browser process starts, and cue passes its gate. It prints no email, no code and no key.
//   env: TAG, ARCH, GH_TOKEN, GITHUB_REPOSITORY, PROOF_EMAIL, PROOF_KEY (hex, 32 bytes), CHANNEL_REF (branch with otp.enc)
'use strict';
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { TAG, ARCH = 'arm64', GITHUB_REPOSITORY: REPO, PROOF_EMAIL, PROOF_KEY, CHANNEL_REF = 'proof-channel' } = process.env;
const PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'OK   ' : 'FAIL '} ${name}${detail ? ` — ${detail}` : ''}`); if (!ok) fails++; };
const browsers = () => spawnSync('pgrep', ['-lf', 'Safari.app/Contents/MacOS/Safari|Google Chrome.app|Firefox.app|Microsoft Edge.app'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).length;
const targets = async () => (await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json()).catch(() => [])).filter((t) => t.type === 'page');

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl); let id = 0; const waits = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); } };
  const ready = new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = async (method, params = {}) => { await ready; const n = ++id; ws.send(JSON.stringify({ id: n, method, params })); return new Promise((res) => waits.set(n, res)); };
  const js = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }); return r.result && r.result.result ? r.result.result.value : undefined; };
  return { js, close: () => { try { ws.close(); } catch {} } };
}
async function waitTarget(pred, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) { const t = (await targets()).find(pred); if (t) return t; }
  throw new Error(`no window: ${what}`);
}
async function waitJs(page, expr, ms) { for (const end = Date.now() + ms; Date.now() < end; await sleep(400)) { if (await page.js(`!!(${expr})`).catch(() => false)) return true; } return false; }
const setInput = (page, id, value) => page.js(`(() => { const el = document.getElementById(${JSON.stringify(id)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);

async function readCode() {
  const key = Buffer.from(PROOF_KEY, 'hex');
  for (const end = Date.now() + 8 * 60_000; Date.now() < end; await sleep(5000)) {
    const r = spawnSync('gh', ['api', `repos/${REPO}/contents/otp.enc?ref=${CHANNEL_REF}`, '-q', '.content'], { encoding: 'utf8' });
    if (r.status !== 0 || !r.stdout.trim()) continue;
    try {
      const raw = Buffer.from(Buffer.from(r.stdout.replace(/\s/g, ''), 'base64').toString('utf8').trim(), 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12)); d.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8').trim();
    } catch { /* not for this key yet */ }
  }
  throw new Error('no code arrived in 8 minutes');
}

(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-proof-'));
  const zip = `cue-${TAG.replace(/^v/, '')}-mac-${ARCH}.zip`;
  execFileSync('gh', ['release', 'download', TAG, '-R', REPO, '-p', zip, '-D', work], { stdio: 'inherit' });
  execFileSync('ditto', ['-x', '-k', path.join(work, zip), work]);
  const appDir = path.join(work, 'cue.app');
  spawnSync('xattr', ['-dr', 'com.apple.quarantine', appDir]);
  const gk = spawnSync('spctl', ['-a', '-vv', appDir], { encoding: 'utf8' });
  check('the release is the notarized public build', /accepted/.test(gk.stderr + gk.stdout), (gk.stderr + gk.stdout).split('\n')[0]);
  const version = spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print CFBundleShortVersionString', path.join(appDir, 'Contents/Info.plist')], { encoding: 'utf8' }).stdout.trim();
  check(`the app is version ${TAG.replace(/^v/, '')}`, version === TAG.replace(/^v/, ''), version);

  const before = browsers();
  const child = spawn(path.join(appDir, 'Contents/MacOS/cue'), [`--remote-debugging-port=${PORT}`], { stdio: 'ignore', detached: true, env: { ...process.env, DO_NOT_TRACK: '1', PROOF_EMAIL: '', PROOF_KEY: '', GH_TOKEN: '' } });
  child.unref();
  try {
    const gateT = await waitTarget((t) => t.url.startsWith('data:text/html') && decodeURIComponent(t.url).includes('Sign in with publik'), 90_000, 'the sign-in gate');
    const gate = cdp(gateT.webSocketDebuggerUrl);
    await waitJs(gate, 'document.querySelector("button.primary")', 30_000);
    const body = await gate.js('document.body.textContent');
    check('the gate says the sign-in is inside cue', /sign in here\. No browser opens\./.test(body || ''), (body || '').replace(/\s+/g, ' ').slice(0, 160));
    await gate.js('document.querySelector("button.primary").click()');

    const embedT = await waitTarget((t) => /^https:\/\/publikhq\.com\/embed\/claim\//.test(t.url), 60_000, 'the publik page in a cue window');
    check('the publik sign-in page opened in a window of cue itself', true, 'https://publikhq.com/embed/claim/<code>');
    const page = cdp(embedT.webSocketDebuggerUrl);
    // 0.2.21: Google and GitHub buttons first. Each opens publik's sign-in window as a window of cue, no browser.
    if (await waitJs(page, 'document.querySelector("[data-embed-providers]")', 30_000)) {
      const labels = await page.js('[...document.querySelectorAll("[data-embed-providers] button")].map((b) => b.innerText).join(" | ")');
      check('the page shows the Google and GitHub buttons', /Continue with Google \| Continue with GitHub/.test(labels || ''), labels);
      for (const [provider, host] of [['google', /^https:\/\/accounts\.google\.com\//], ['github', /^https:\/\/github\.com\/login/]]) {
        await page.js(`document.querySelector("[data-provider=${provider}]").click()`);
        const popupT = await waitTarget((t) => t.id !== embedT.id && (host.test(t.url) || t.url.includes('/signin-popup')), 30_000, `the ${provider} window`).catch(() => null);
        let at = popupT ? popupT.url : '';
        for (const end = Date.now() + 30_000; popupT && Date.now() < end && !host.test(at); await sleep(500)) at = ((await targets()).find((t) => t.id === popupT.id) || {}).url || at;
        const seen = (await targets()).map((t) => t.url.split('?')[0].slice(0, 60)).join(' , ');
        const words = await page.js('document.body.innerText.replace(/\\s+/g, " ").slice(0, 160)');
        check(`${provider}: its sign-in page opened in a window of cue`, !!popupT && host.test(at), `${at.split('?')[0]} | windows: ${seen} | page: ${words}`);
        if (popupT) await fetch(`http://127.0.0.1:${PORT}/json/close/${popupT.id}`).catch(() => {});
        // Wait until that window is gone: a press in the same instant would reuse the closing window by its name.
        for (const end = Date.now() + 15_000; popupT && Date.now() < end && (await targets()).some((t) => t.id === popupT.id); ) await sleep(300);
        await sleep(1000);
        await page.js('[...document.querySelectorAll("button")].find((b) => b.innerText === "Cancel")?.click()');
        await waitJs(page, 'document.querySelector("[data-embed-providers]")', 20_000);
      }
      check('no browser process started for Google or GitHub', browsers() <= before, `before ${before}, after ${browsers()}`);
      if (process.env.BUTTONS_ONLY === 'true') {
        // No email and no code: only the buttons and their windows are checked.
        console.log('BUTTONS_ONLY: stop before the email sign-in');
        page.close(); gate.close();
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
        console.log(fails ? `FAILED ${fails}` : 'PASSED');
        process.exit(fails ? 1 : 0);
      }
      await page.js('document.querySelector("[data-embed-use-email]").click()');
    }
    if (!(await waitJs(page, 'document.getElementById("embed-email")', 60_000))) throw new Error('no email field');
    await setInput(page, 'embed-email', PROOF_EMAIL);
    await page.js('document.querySelector("form button[type=submit]").click()');
    if (!(await waitJs(page, 'document.getElementById("embed-otp")', 60_000))) throw new Error('no code field');
    console.log(`CODE_REQUESTED ${new Date().toISOString()}`);
    const code = await readCode();
    await setInput(page, 'embed-otp', code);
    await page.js('document.querySelector("form button[type=submit]").click()');

    let outcome = 'timeout';
    for (const end = Date.now() + 90_000; Date.now() < end; await sleep(400)) {
      const now = (await targets()).find((t) => t.id === embedT.id);
      if (!now || now.url.includes('/embed/done')) { outcome = 'done'; break; }
      if (await page.js('!!document.querySelector("[data-embed-paywall]")').catch(() => false)) { outcome = 'paywall'; break; }
    }
    console.log(`AFTER_SIGN_IN ${outcome}`);
    check('after sign-in the page shows the paywall or ends', outcome !== 'timeout');
    if (outcome === 'paywall') {
      const f = JSON.parse(await page.js('(() => { const h = document.querySelector("[data-embed-paywall]").innerHTML; return JSON.stringify({ reason: h.includes("data-credit-reason"), trial: h.includes("data-trial-banner"), order: h.indexOf("data-ai-cost-callout") < h.indexOf("data-trial-banner") && h.indexOf("data-trial-banner") < h.indexOf("Start Pro"), skip: h.includes("data-skip-for-now") }); })()'));
      check('paywall: the reason is first, then the free trial, then the plans, with Skip', f.reason && f.trial && f.order && f.skip, JSON.stringify(f));
      await page.js('document.querySelector("[data-skip-for-now]").click()');
    }
    let gone = false;
    for (const end = Date.now() + 40_000; Date.now() < end; await sleep(500)) { if (!(await targets()).some((t) => t.id === embedT.id)) { gone = true; break; } }
    check('the sign-in sheet closed by itself at the end', gone);
    let passed = false, left = [];
    for (const end = Date.now() + 40_000; Date.now() < end; await sleep(1000)) {
      left = await targets();
      if (left.length && !left.some((t) => t.url.startsWith('data:text/html') && decodeURIComponent(t.url).includes('Sign in with publik'))) { passed = true; break; }
    }
    check('cue passed its gate: the sign-in screen is gone and the app window is open', passed, left.map((t) => t.url.split('?')[0].replace(/^.*\//, '').slice(0, 40)).join(', '));
    check('no publik page is left in any cue window', !left.some((t) => t.url.includes('publikhq.com')));
    check('no browser process started on the machine', browsers() <= before, `before ${before}, after ${browsers()}`);
    page.close(); gate.close();
  } catch (e) { check('the proof ran to the end', false, e.message); }
  finally { try { process.kill(-child.pid, 'SIGKILL'); } catch {} spawnSync('pkill', ['-9', '-f', 'cue.app/Contents/MacOS']); }
  console.log(fails ? `RESULT: ${fails} check(s) failed` : 'RESULT: all checks passed');
  process.exit(fails ? 1 : 0);
})();
