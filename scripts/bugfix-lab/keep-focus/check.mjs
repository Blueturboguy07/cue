// Test harness only (never merged). Chrome with a text field is the app a person works in; cue lies over it.
// Real mouse and key events of the system; the page of Chrome says where the letters arrive.
// The fresh check of 0.2.38: what the builders did not run. usage: node check.mjs <os> <before> <after> <out dir>
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const [os_, before, mid, after, out] = process.argv.slice(2);
let label = `${os_}-before`, cuePath = before, K = 1;
const mac = process.platform === 'darwin', here = import.meta.dirname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(out, { recursive: true });
const rows = [];
const log = (o) => { rows.push(o); console.log(JSON.stringify(o)); };

// ---- input helper
let ps, waiting;
if (!mac) {
  ps = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'in.ps1')], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = ''; ps.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) > -1) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); waiting?.(l); } });
}
const ask = (...a) => mac ? execFileSync(path.join(here, 'in'), a.map(String), { encoding: 'utf8' }).trim()
  : new Promise((r) => { waiting = (l) => { waiting = null; try { r(JSON.parse(l)); } catch { r(l); } }; ps.stdin.write(JSON.stringify(a) + '\n'); });
const MACKEY = { a: 0, c: 8, v: 9, slash: 44, enter: 36, esc: 53, right: 124, f: 3, down: 125 };
const WINKEY = { a: 65, c: 67, v: 86, slash: 0xBF, enter: 13, esc: 27, right: 39, down: 40, win: 0x5B };
const key = (k, mod = '') => ask('key', (mac ? MACKEY : WINKEY)[k], mac ? mod.replace('mod', 'cmd') : mod.replace('mod', 'ctrl'));
const type = (t) => ask('type', t);
const shot = async (n) => { const f = path.join(out, `${label}-${n}.png`); if (mac) execFileSync('screencapture', ['-x', f]); else await ask('shot', f); };
const clip = async (v) => mac ? (v === undefined ? execFileSync('pbpaste', { encoding: 'utf8' }) : execFileSync('pbcopy', { input: v })) : execFileSync('powershell', ['-NoProfile', '-Command', v === undefined ? 'Get-Clipboard -Raw' : `Set-Clipboard -Value '${v}'`], { encoding: 'utf8' }).trim();

// ---- false publik and model server
const sse = (t) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: t } }] })}\n\n`;
const posts = []; let noMoney = false;
http.createServer((q, s) => {
  if (q.url.startsWith('/api/v1/wallet')) { s.setHeader('content-type', 'application/json'); return s.end(JSON.stringify({ claim_state: 'claimed', account: { email: 'lab@example.com' }, plan: { kind: 'plan', label: 'Lab' }, balance_micros: 5e6, plan_embed_url: 'http://127.0.0.1:8899/embed/plan/x' })); }
  if (q.url.startsWith('/bad/')) { s.statusCode = 401; s.setHeader('content-type', 'application/json'); return s.end('{"error":{"message":"Incorrect API key provided","code":"invalid_api_key"}}'); }
  if (q.url.startsWith('/embed/')) { s.setHeader('content-type', 'text/html'); return s.end('<title>plan</title><body style="margin:0"><input id=e autofocus style="width:90%;height:200px">'); }
  if (noMoney && q.method === 'POST' && q.url.includes('/chat/completions')) { s.statusCode = 402; s.setHeader('content-type', 'application/json'); return s.end(JSON.stringify({ error: { type: 'insufficient_credit', message: 'Your balance is used up.', claim_state: 'claimed', top_up_url: 'https://publikhq.com/wallet/add' } })); }
  if (q.method === 'POST' && q.url.includes('/chat/completions')) {
    posts.push(q.url); s.writeHead(200, { 'content-type': 'text/event-stream' });
    const words = 'Alpha bravo charlie delta echo foxtrot golf hotel india juliet.'.split(' '); let i = 0;
    const t = setInterval(() => { if (i < words.length) s.write(sse((i ? ' ' : '') + words[i++])); else { clearInterval(t); s.write(`data: ${JSON.stringify({ id: 'x', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`); s.end(); } }, 150);
    return;
  }
  if (q.url === '/page') { s.setHeader('content-type', 'text/html'); return s.end('<title>work</title><body style="margin:0"><textarea id=t style="width:100vw;height:100vh;box-sizing:border-box;font:16px sans-serif" autofocus></textarea><script>window.blurs=0;addEventListener("blur",()=>blurs++)</script>'); }
  s.statusCode = 404; s.end('{}');
}).listen(8899, '127.0.0.1');

// ---- CDP
async function cdp(port, match) {
  for (let i = 0; i < 120; i++) {
    try {
      const t = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((x) => x.type === 'page' && x.url.includes(match));
      if (t) {
        const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
        let n = 0; const wait = new Map(); ws.onmessage = (m) => { const d = JSON.parse(m.data); wait.get(d.id)?.(d); wait.delete(d.id); };
        return (expression) => new Promise((r) => { const id = ++n; wait.set(id, (d) => r(d.result?.result?.value ?? (d.result?.exceptionDetails ? `ERR ${d.result.exceptionDetails.exception?.description}` : undefined))); ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } })); setTimeout(() => r('TIMEOUT'), 8000); });
      }
    } catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error(`no page ${match} on ${port}`);
}

// ---- Chrome in front
const chromeExe = mac ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(fs.existsSync);
const chrome = spawn(chromeExe, ['--remote-debugging-port=9444', `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), 'lab-chrome-'))}`, '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen', '--window-position=0,30', '--window-size=1000,720', 'http://127.0.0.1:8899/page'], { stdio: 'ignore', detached: true });
const C = await cdp(9444, '/page');
await sleep(2500);
const toChrome = async () => { const [x, y] = await C('[screenX + 50, screenY + (outerHeight - innerHeight) + innerHeight - 60]'); await ask('click', x, y); await sleep(500); };
await toChrome();
const front = async () => String(await ask('front')).replace('com.google.Chrome', 'chrome').replace('com.cue.overlay', 'cue');
let seq = 0;
/** What a person sees after `name`: who is in front, and where three typed letters go. */
async function check(name, extra = {}) {
  const f = await front(); const blurs = await C('blurs'); const t = `q${seq++}z`;
  await type(t); await sleep(250);
  const text = await C('t.value'); const ok = String(text).includes(t);
  log({ run: label, step: name, front: f, lettersGoToChrome: ok, chromeHasFocus: await C('document.hasFocus()'), chromeBlurs: blurs, ...extra });
  return ok;
}
const step = async (name, fn) => { try { await fn(); } catch (e) { log({ run: label, step: name, error: String(e.message).slice(0, 300) }); } };

// ---- cue, as often as needed
const data = mac ? path.join(os.homedir(), 'Library/Application Support') : process.env.APPDATA;
const shared = path.join(mac ? data : process.env.LOCALAPPDATA, 'publik', 'apps');
const file = path.join(data, 'cue', 'cue-data.json');
const settings = () => JSON.parse(fs.readFileSync(file, 'utf8'));
fs.mkdirSync(shared, { recursive: true });
fs.writeFileSync(path.join(shared, 'cue.json'), JSON.stringify({ key: 'pk_live_lab_x', base_url: 'http://127.0.0.1:8899/v1', install_id: 'lab', claim_url: null, choice: 'publik' }));
const BASE = { onboarded: true, feedbackStepSeen: true, provider: 'publik', publik: { choice: 'publik', defaultApplied: true, disclosureAccepted: 1 } };
const fresh = (more = {}) => { fs.rmSync(path.join(data, 'cue'), { recursive: true, force: true }); fs.mkdirSync(path.join(data, 'cue'), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ ...BASE, ...more })); };
let Q;
const spy = `(() => { if (window.__tracks) return; window.__tracks = []; for (const n of ['getUserMedia', 'getDisplayMedia']) { const o = navigator.mediaDevices[n].bind(navigator.mediaDevices); navigator.mediaDevices[n] = async (c) => { const s = await o(c); s.getTracks().forEach((t) => __tracks.push([n, t])); return s; }; } })()`;
async function start(which, { args = [], env: more = {} } = {}) {
  cuePath = which; label = `${os_}-${which === before ? 'before' : which === mid ? 'mid' : 'after'}`;
  const env = { PUBLIK_ORIGIN: 'http://127.0.0.1:8899', DO_NOT_TRACK: '1', PUBLIK_UPDATES: '0', CUE_NO_MOVE_PROMPT: '1', SESSIONNAME: 'Console', ...more };
  const all = ['--remote-debugging-port=9333', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', ...args], logs = path.join(out, `${label}-cue.log`);
  if (mac) execFileSync('open', [...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]), '--stdout', logs, '--stderr', logs, which, '--args', ...all]);
  else spawn(which, all, { env: { ...process.env, ...env }, detached: true, stdio: ['ignore', fs.openSync(logs, 'a'), fs.openSync(logs, 'a')] });
  Q = await cdp(9333, 'renderer/index.html'); await sleep(3500); await Q(spy);
}
const alive = async () => { try { await fetch('http://127.0.0.1:9333/json/list'); return true; } catch { return false; } };
async function stop() { await lab('quit'); for (let i = 0; i < 20 && await alive(); i++) await sleep(300); await sleep(700); }
const lab = async (what) => { try { return await (await fetch(`http://127.0.0.1:8898/${what}`)).json(); } catch (e) { return String(e.message); } };
const at = (sel, fx = 0.5, fy = 0.5) => Q(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return 'missing'; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [Math.round(screenX + r.x + r.width * ${fx}), Math.round(screenY + r.y + r.height * ${fy})]; })()`);
const press = async (sel, how = '') => { const p = await at(sel); if (!Array.isArray(p)) throw new Error(`${sel}: ${p}`); await ask('click', Math.round(p[0] * K), Math.round(p[1] * K), how); await sleep(450); };
const drag = async (x, y, a, b) => { await ask('drag', ...[x, y, a, b].map((v) => Math.round(v * K))); await sleep(700); };
const wins = async () => String(await ask('wins', 'cue'));
const rect = (sel) => Q(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [screenX + r.left, screenY + r.top, screenX + r.right, screenY + r.bottom].map(Math.round); })()`);
const screenOf = () => Q('[screen.availLeft, screen.availTop, screen.availLeft + screen.availWidth, screen.availTop + screen.availHeight]');
const tracks = () => Q('__tracks.map(([n, t]) => n + ":" + t.kind + ":" + t.readyState).join(" ")');
const pill = () => Q("(() => { const t = document.querySelector('#toolbar').getBoundingClientRect(); for (let x = t.left + 4; x < t.right; x += 3) { const e = document.elementFromPoint(x, t.top + t.height / 2); if (e && e.closest('#toolbar') && !e.closest('button, input, .tb-opacity-wrap')) return [Math.round(screenX + x), Math.round(screenY + t.top + t.height / 2)]; } })()");
const moveBy = async (dx, dy) => { const p = await pill(); await drag(p[0], p[1], p[0] + dx, p[1] + dy); };
const buttonWith = (t) => Q(`(() => { const b = [...document.querySelectorAll('button')].find((e) => e.offsetParent && e.textContent.trim().startsWith(${JSON.stringify(t)})); if (!b) return [...document.querySelectorAll('button')].filter((e) => e.offsetParent).map((e) => e.textContent.trim()).join('|'); b.id = b.id || 'lab-b'; return '#' + b.id; })()`);
const mode = () => Q("document.documentElement.classList.contains('screen-mode') ? 'screen' : 'meeting'");
await check('before cue starts'); await shot('0-no-cue');

const WHICH = [after];
const inBox = async (n) => { await press('#input-area'); await type('box'); await sleep(250); log({ run: label, step: n, value: await Q("document.querySelector('#input').value"), front: await front() }); await key('a', 'mod'); await key('esc'); await toChrome(); };
// 3. a button that puts the writing mark into a field: do the letters go there?
await step('own key', async () => {
  for (const which of WHICH) { fresh({ provider: 'openai', apiKeys: {} }); await start(which); await toChrome();
    const b = await buttonWith('Use my own'); if (!String(b).startsWith('#')) { log({ run: label, step: '3 no button', b }); await shot('3-none'); await stop(); continue; }
    await press(b); await sleep(600); await type('NEWKEY'); await sleep(300); await shot('3-own-key');
    log({ run: label, step: '3 "Use my own API key", then type at once', field: await Q("document.activeElement.id + '=' + document.activeElement.value"), front: await front(), otherAppGotTheKey: String(await C('t.value')).includes('NEWKEY') }); await C("t.value = ''"); await toChrome(); await check('3 Chrome after the key'); await press('#key-openai'); await type('more'); await sleep(200); log({ run: label, step: '3 press into the key field and type', field: await Q("document.querySelector('#key-openai').value"), front: await front() }); await toChrome(); await stop(); }
});
await step('others', async () => {
  for (const which of WHICH) { fresh(); await start(which); await toChrome();
    await press('#hide-btn'); await lab('tray'); await sleep(900); await check('4 Show cue in the menu bar', { collapsed: await Q("document.querySelector('#panel-wrap').classList.contains('collapsed')") }); await inBox('4 question box after Show'); await check('4 Chrome after Show and the question box'); await press('#hide-btn'); await check('4 a button after Show'); await press('#hide-btn');
    await lab('consent'); await sleep(1200); const f = await front(); await shot('4-consent'); await key('esc'); await sleep(600); log({ run: label, step: '4 access question, Escape', front: f, closed: await Q("document.querySelector('#consent-scrim').classList.contains('hidden')") });
    await Q("document.querySelector('#consent-scrim').classList.contains('hidden') || document.querySelector('#cs-deny').click()"); await toChrome(); await check('4 Chrome after the access question'); await press('#hide-btn'); await check('4 a button after the access question'); await press('#hide-btn'); await inBox('4 question box after the access question');
    noMoney = true; await press('#input-area'); await type('no money'); await key('enter'); await sleep(300);
    try { const P = await cdp(9333, '/embed/plan'); await sleep(2000); const g = await front(); await shot('4-plan-page'); await type('inpage'); await sleep(300); log({ run: label, step: '4 type in the plan page', value: await P('e.value'), front: g, wins: await wins() }); await lab('close-child'); await sleep(1500); await check('4 after the plan page closed, no press'); await toChrome(); await check('4 Chrome after the plan page'); await press('#hide-btn'); await check('4 a button after the plan page'); await press('#hide-btn'); await inBox('4 question box after the plan page'); } catch (e) { await shot('4-no-plan-page'); log({ run: label, step: '4 plan page', error: e.message }); }
    noMoney = false; await toChrome(); await stop(); }
});
const again = async () => { execFileSync('open', [cuePath]); await sleep(3000); };
await step('file box', async () => { // mid = the pull request before the last repair
  if (!mac) return;
  for (const which of [mid, after]) { fresh(); await start(which); await toChrome();
    await again(); await check('7 a second start of cue'); await check('7 and the next letters');
    Q('void window.cue.pickProfileDocument()'); await sleep(2500); await shot('7-file-box'); log({ run: label, step: '7 file box open', front: await front(), wins: await wins() });
    execFileSync('open', [cuePath]); for (const ms of [250, 250, 600, 1900]) { await sleep(ms); log({ run: label, step: `7 second start with the file box, ${ms} ms more`, front: await front(), wins: await wins() }); }
    await shot('7-file-box-second-start'); await key('esc'); await sleep(900); log({ run: label, step: '7 after Escape', front: await front(), wins: await wins() }); await shot('7-after-escape'); await toChrome(); await check('7 Chrome after the file box'); await stop(); }
});
const view = async (n) => { const p = await rect('#panel-wrap'), b = await rect('#toolbar'), a = await screenOf(); const seen = (r) => Math.max(0, Math.min(r[2], a[2]) - Math.max(r[0], a[0])); log({ run: label, step: n, panel: p, area: a, panelSeen: seen(p), barSeen: seen(b) }); return p; };
await step('half outside', async () => {
  for (const which of [mid, after]) { fresh(); await start(which); await toChrome(); const q = await pill(), a = await screenOf(); await drag(q[0], q[1], a[2] - 3, q[1]); let r = await view('6 bar pushed to the right edge'); await drag(r[0] + 2, r[1] + 120, a[2] - 3, r[1] + 120); r = await view('6 then the left edge pulled to the right'); await shot('6-right');
    await drag(r[0] + 2, r[1] + 120, a[2] - 420, r[1] + 120); await view('6 and the edge pulled back'); await stop(); }
});
await step('microphone', async () => { // an assistant starts a session: the switch asks, and one press ends it
  for (const which of [mid, after]) { fresh(); await start(which); await toChrome(); await lab('listen!'); await sleep(2000); await press('#stop-btn'); await sleep(900); log({ run: label, step: '5 an assistant started to listen, then one press on End session', tracks: await tracks(), main: await lab('state') }); await stop(); }
});
fs.writeFileSync(path.join(out, 'check.json'), JSON.stringify(rows, null, 1));
if (mac) try { process.kill(-chrome.pid); } catch { /* gone */ } else try { execFileSync('taskkill', ['/F', '/T', '/PID', String(chrome.pid)]); } catch { /* gone */ }
ps?.stdin.end();
process.exit(0);
