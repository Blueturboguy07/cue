// Test harness only (never merged). Chrome with a text field is the app a person works in; cue lies over it.
// Real mouse and key events of the system; the page of Chrome says where the letters arrive.
// usage: node run.mjs <label> <cue app or exe> <out dir>
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const [label, cuePath, out] = process.argv.slice(2);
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
const posts = [];
http.createServer((q, s) => {
  if (q.url.startsWith('/api/v1/wallet')) { s.setHeader('content-type', 'application/json'); return s.end(JSON.stringify({ claim_state: 'claimed', account: { email: 'lab@example.com' }, plan: { kind: 'plan', label: 'Lab' }, balance_micros: 5e6 })); }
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

// ---- settings of cue, sign-in file
const data = mac ? path.join(os.homedir(), 'Library/Application Support') : process.env.APPDATA;
const shared = path.join(mac ? data : process.env.LOCALAPPDATA, 'publik', 'apps');
fs.rmSync(path.join(data, 'cue'), { recursive: true, force: true });
fs.mkdirSync(shared, { recursive: true }); fs.mkdirSync(path.join(data, 'cue'), { recursive: true });
fs.writeFileSync(path.join(shared, 'cue.json'), JSON.stringify({ key: 'pk_live_lab_x', base_url: 'http://127.0.0.1:8899/v1', install_id: 'lab', claim_url: null, choice: 'publik' }));
fs.writeFileSync(path.join(data, 'cue', 'cue-data.json'), JSON.stringify({ onboarded: true, feedbackStepSeen: true, provider: 'publik' }));
const env = { PUBLIK_ORIGIN: 'http://127.0.0.1:8899', DO_NOT_TRACK: '1', PUBLIK_UPDATES: '0', CUE_NO_MOVE_PROMPT: '1', ...(process.env.CUE_NO_PROTECT ? { CUE_NO_PROTECT: '1' } : {}) };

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
await check('before cue starts');

// ---- start cue as a person does
if (mac) execFileSync('open', [...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]), '--stdout', path.join(out, `${label}-cue.log`), '--stderr', path.join(out, `${label}-cue.log`), cuePath, '--args', '--remote-debugging-port=9333']);
else spawn(cuePath, ['--remote-debugging-port=9333'], { env: { ...process.env, ...env }, detached: true, stdio: ['ignore', fs.openSync(path.join(out, `${label}-cue.log`), 'a'), fs.openSync(path.join(out, `${label}-cue.log`), 'a')] });
let Q = await cdp(9333, 'renderer/index.html');
await sleep(4000);
await shot('start'); await check('first open of cue, no press');
await toChrome(); await check('press into Chrome');
const at = (sel, Z = Q, fx = 0.5, fy = 0.5) => Z(`(() => { const e = typeof ${JSON.stringify(sel)} === 'string' && document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [Math.round(screenX + r.x + r.width * ${fx}), Math.round(screenY + r.y + r.height * ${fy})]; })()`);
const press = async (sel, how = '', Z = Q) => { const p = await at(sel, Z); if (!Array.isArray(p)) throw new Error(`${sel}: ${p}`); await ask('click', p[0], p[1], how); await sleep(450); };
const wins = async () => String(await ask('wins', 'cue'));
log({ run: label, step: 'windows of cue', wins: await wins(), vis: await Q('document.visibilityState') });

await step('hide', async () => { await press('#hide-btn'); await check('press on Hide', { collapsed: await Q("document.querySelector('#panel-wrap').classList.contains('collapsed')") }); await press('#hide-btn'); await check('press on Show', { collapsed: await Q("document.querySelector('#panel-wrap').classList.contains('collapsed')") }); await toChrome(); });
await step('shortcut', async () => { for (const n of ['Hide', 'Show']) { await key('slash', 'mod,shift'); await sleep(400); await check(`${n} with the shortcut`, { collapsed: await Q("document.querySelector('#panel-wrap').classList.contains('collapsed')") }); } });
await step('drag', async () => { const before = await Q('[screenX, screenY]'); const r = await Q("(() => { const t = document.querySelector('#toolbar').getBoundingClientRect(); for (let x = t.left + 4; x < t.right; x += 3) { const e = document.elementFromPoint(x, t.top + t.height / 2); if (e && e.closest('#toolbar') && !e.closest('button, input, .tb-opacity-wrap')) return [Math.round(screenX + x), Math.round(screenY + t.top + t.height / 2)]; } })()"); await ask('drag', r[0], r[1], r[0] + 40, r[1] + 30); await sleep(700); await check('drag of the bar', { moved: [before, await Q('[screenX, screenY]')] }); await toChrome(); });
await step('opacity', async () => { await press('#opacity-btn'); const a = await at('#tb-opacity-slider', Q, 0.9), b = await at('#tb-opacity-slider', Q, 0.5); const v = await Q("document.querySelector('#tb-opacity-slider').value"); await ask('drag', a[0], a[1], b[0], b[1]); await sleep(300); await check('opacity slider', { value: [v, await Q("document.querySelector('#tb-opacity-slider').value")] }); await ask('drag', b[0], b[1], b[0] + 200, b[1]); await press('#opacity-btn'); await toChrome(); });
await step('settings', async () => {
  await press('#tb-settings-btn'); await check('press on Settings', { open: await Q("!document.querySelector('#settings-scrim').classList.contains('hidden')") });
  await press('.s-tab[data-tab="resume"], .s-tab:nth-child(3)'); await check('press on a tab in Settings', { tab: await Q("document.querySelector('.s-tab.on').dataset.tab") });
  await press('#resume-text'); await type('cv text'); await sleep(200); log({ run: label, step: 'type into the résumé box of Settings', value: await Q("document.querySelector('#resume-text').value"), front: await front(), chromeHasFocus: await C('document.hasFocus()') });
  await toChrome(); await check('back in Chrome after the résumé box');
  await press('#upload-resume-btn'); await sleep(2500); await shot('file-box'); log({ run: label, step: 'file box open', front: await front(), chromeHasFocus: await C('document.hasFocus()') });
  await key('esc'); await sleep(1500); log({ run: label, step: 'file box closed with Escape', front: await front(), name: await Q("document.querySelector('#upload-resume-btn').textContent") });
  await toChrome(); await check('Chrome after the file box');
  await press('.s-tab[data-tab="resume"], .s-tab:nth-child(3)'); await check('press on a tab after the file box');
  await press('.s-tab[data-tab="transcription"]'); await press('[data-stt-provider="local"]'); await sleep(600);
  const sel = await Q("(() => { const s = [...document.querySelectorAll('select')].find((e) => e.offsetParent && e.options.length > 1); if (!s) return 'none'; s.id = s.id || 'lab-select'; return [s.id, s.value]; })()");
  if (Array.isArray(sel)) { await toChrome(); await press(`#${sel[0]}`); await sleep(500); await shot('select'); log({ run: label, step: 'select open', front: await front(), chromeHasFocus: await C('document.hasFocus()') }); const p = await at(`#${sel[0]}`); await ask('click', p[0], p[1] + (mac ? 22 : -100)); await sleep(500); await check('choice in a select', { value: [sel[1], await Q(`document.querySelector('#${sel[0]}').value`)] }); } else log({ run: label, step: 'select', found: sel });
  await Q("document.querySelector('#settings-scrim').classList.contains('hidden') || document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))"); await sleep(600); await toChrome();
});
const inputValue = () => Q("document.querySelector('#input').value");
await step('text box', async () => {
  await press('#input-area'); await type('hello cue'); await sleep(250); const f = await front(); await shot('textbox');
  log({ run: label, step: 'type into the question box', value: await inputValue(), front: f, chromeHasFocus: await C('document.hasFocus()'), cueHasFocus: await Q('document.hasFocus()') });
  await clip('old'); await key('a', 'mod'); await sleep(100); await key('c', 'mod'); await sleep(300); const copied = await clip(); await key('right'); await key('v', 'mod'); await sleep(300);
  log({ run: label, step: 'select all, copy, paste', copied, value: await inputValue() });
  await key('esc'); await sleep(250); log({ run: label, step: 'Escape in the question box', value: await inputValue() });
  await toChrome(); await check('press into Chrome after the question box'); await press('#hide-btn'); await check('press on Hide after the question box'); await press('#hide-btn'); await check('press on Show after the question box'); await sleep(200);
  log({ run: label, step: 'windows after the question box', wins: await wins() });
});
await step('first letter', async () => { const p = await at('#input-area'); await ask('click', p[0], p[1]); await type('first'); await sleep(300); log({ run: label, step: 'type at once after the press', value: await inputValue(), front: await front() }); await press('#hide-btn'); await press('#hide-btn'); await press('#input-area'); await key('a', 'mod'); await key('esc'); log({ run: label, step: 'question box again after a button, while cue has the keyboard', value: await inputValue() }); await toChrome(); });
await step('answer', async () => {
  await press('#input-area'); await type('a question'); await key('enter'); await sleep(200); await toChrome(); await check('while the answer comes'); await sleep(3500);
  await check('after the answer came', { posts: posts.length, answer: String(await Q("(document.querySelector('#answer, .answer, #answer-area, #messages') || document.querySelector('#panel')).innerText")).replace(/\s+/g, ' ').slice(-160) });
  const word = await Q("(() => { const w = document.createTreeWalker(document.querySelector('#panel-wrap'), NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) { const i = n.data.indexOf('charlie'); if (i > -1) { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 7); const b = r.getBoundingClientRect(); return [Math.round(screenX + b.x + b.width / 2), Math.round(screenY + b.y + b.height / 2)]; } } return 'none'; })()");
  if (!Array.isArray(word)) { log({ run: label, step: 'select a word of the answer', word }); return; }
  await clip('old'); await ask('click', word[0], word[1], 'double'); await sleep(400); await key('c', 'mod'); await sleep(300); log({ run: label, step: 'select a word of the answer and copy by keyboard', copied: await clip(), front: await front() });
  await toChrome(); await check('Chrome after the copy'); await clip('old'); await ask('click', word[0], word[1], 'right'); await sleep(600); await shot('menu'); await key('down'); await sleep(150); await key('enter'); await sleep(400); await shot('menu-done'); log({ run: label, step: 'Copy in the right-click menu', copied: await clip(), front: await front() });
  await toChrome(); await press('#hide-btn'); await check('a button while an old selection shows'); await press('#hide-btn'); await toChrome();
});
await step('bug page', async () => {
  await press('#report-btn'); const R = await cdp(9333, 'renderer/report.html'); await sleep(2000); await type('bug text'); await sleep(300); await shot('bug-page');
  log({ run: label, step: 'type on the bug page', front: await front(), text: await R("(() => { const f = (r) => { for (const e of r.querySelectorAll('*')) { if (e.localName === 'textarea' && e.value) return e.value; if (e.shadowRoot) { const v = f(e.shadowRoot); if (v) return v; } } return ''; }; return f(document); })()") });
  const x = await R("(() => { const f = (r) => { for (const e of r.querySelectorAll('*')) { if (e.localName === 'header' && e.querySelector('button')) return e.querySelector('button'); if (e.shadowRoot) { const v = f(e.shadowRoot); if (v) return v; } } return null; }; const b = f(document).getBoundingClientRect(); return [Math.round(screenX + (outerWidth - innerWidth) / 2 + b.x + b.width / 2), Math.round(screenY + outerHeight - innerHeight + b.y + b.height / 2)]; })()");
  await ask('click', x[0], x[1]); await sleep(1500); log({ run: label, step: 'bug page closed', wins: await wins() }); await check('after the bug page, no press'); await toChrome(); await check('Chrome after the bug page'); await press('#hide-btn'); await check('a button after the bug page'); await press('#hide-btn'); await toChrome();
});
if (mac) await step('full screen', async () => {
  await key('f', 'cmd,ctrl'); await sleep(3500); await shot('fullscreen'); log({ run: label, step: 'Chrome in full screen', wins: await wins(), full: await C('innerHeight === screen.height') }); await check('in full screen'); await press('#hide-btn'); await check('press on Hide in full screen'); await press('#hide-btn');
  await press('#input-area'); await type('full'); await sleep(250); log({ run: label, step: 'question box in full screen', value: await inputValue(), front: await front(), stillFull: await C('innerHeight === screen.height') }); await key('esc'); await toChrome(); await key('f', 'cmd,ctrl'); await sleep(3000); await toChrome();
});
if (!mac) await step('start menu', async () => { await press('#input-area'); await type('x'); await key('esc'); await ask('key', 0x5B); await sleep(1200); const f = await front(); await shot('startmenu'); log({ run: label, step: 'Start menu after the question box', front: f }); await ask('key', 0x1B); await sleep(500); await toChrome(); await check('Chrome after the Start menu'); });
if (mac) await step('screen reader view', async () => { const p = await at('#hide-btn'); log({ run: label, step: 'what VoiceOver finds', ax: await ask('ax', 'com.cue.overlay', 'dump', p[0], p[1]), front: await front() }); });
if (mac) await step('screen reader view', async () => { await ask('ax', 'com.cue.overlay', 'on'); await sleep(2500); const p = await at('#hide-btn'); log({ run: label, step: 'what VoiceOver finds, accessibility on', ax: await ask('ax', 'com.cue.overlay', 'dump', p[0], p[1]), front: await front() }); });
await step('screen reader', async () => {
  if (mac) { const on = await ask('ax', 'com.cue.overlay', 'on'); await sleep(2500); const b = await ask('ax', 'com.cue.overlay', 'press', 'Hide'); await sleep(500); await check('VoiceOver press on Hide', { on, b, collapsed: await Q("document.querySelector('#panel-wrap').classList.contains('collapsed')") }); await ask('ax', 'com.cue.overlay', 'press', 'Show'); await toChrome(); const r = await ask('ax', 'com.cue.overlay', 'focus'); await sleep(500); await type('vo'); await sleep(250); log({ run: label, step: 'VoiceOver focus on the question box', r, value: await inputValue(), front: await front() }); }
  else { const r = await ask('uia'); await sleep(500); await type('vo'); await sleep(250); log({ run: label, step: 'screen reader focus on the question box', r, value: await inputValue(), front: await front() }); }
  await toChrome();
});
await step('quit', async () => { await press('#quit-btn'); await sleep(2500); let alive = true; try { await fetch('http://127.0.0.1:9333/json/list'); } catch { alive = false; } await check('after Quit', { cueRuns: alive }); });
fs.writeFileSync(path.join(out, `${label}.json`), JSON.stringify(rows, null, 1));
if (mac) try { process.kill(-chrome.pid); } catch { /* gone */ } else try { execFileSync('taskkill', ['/F', '/T', '/PID', String(chrome.pid)]); } catch { /* gone */ }
ps?.stdin.end();
process.exit(0);
