// "Report a Bug" (src/report.js, src/electron-report.cjs, renderer/publik-report.js) with a pretended Electron.
// The report goes to a server on this computer. Nothing here talks to publikhq.com.
const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { readSource } = require('./source-text');

const windows = [];
class BrowserWindow extends EventEmitter {
  constructor(options) {
    super();
    Object.assign(this, { options, sent: [], webContents: new EventEmitter() });
    Object.assign(this.webContents, { setWindowOpenHandler() {}, send: (name) => this.sent.push(name) });
    windows.push(this);
  }
  loadFile(_file, { query }) { this.query = query; }
  setContentProtection(on) { this.protected = on; }
  show() { this.protected = false; this.emit('show'); } // Windows: a hidden window loses its protection when it is shown
  isDestroyed() { return false; }
  isMinimized() { return false; }
  isFocused() { return false; }
  static fromWebContents(page) { return windows.find((w) => w.webContents === page); }
}
for (const name of ['focus', 'setHiddenInMissionControl', 'setMenuBarVisibility', 'setAlwaysOnTop']) BrowserWindow.prototype[name] = () => {};
const ipcMain = Object.assign(new EventEmitter(), { handle: (_name, run) => { ipcMain.sendReport = run; } });
const app = Object.assign(new EventEmitter(), {
  getName: () => 'MicrosoftEdgeUpdate', getVersion: () => '9.9.9', whenReady: () => new Promise(() => {}), focus() {}, setAppUserModelId() {},
  requestSingleInstanceLock: () => true, exit() {},
});
const area = { x: 0, y: 0, width: 1280, height: 800 };
const electron = {
  app, ipcMain, BrowserWindow, net: { fetch }, shell: {}, Menu: class { static setApplicationMenu() {} },
  screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: area }) },
};
const load = Module._load;
Module._load = (name, ...more) => (name === 'electron' ? electron : load(name, ...more));
process.getSystemVersion ??= () => '15.6';
const report = require('../src/report');
Module._load = load;

test('the report has the slug, the version and the install key, and its window stays out of screen shares', async (t) => {
  let got;
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const field = (name) => new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(text)?.[1];
    got = { url: request.url, key: request.headers.authorization, slug: field('appSlug'), version: field('appVersion'), surface: field('surface') };
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.close(); server.closeAllConnections?.(); });

  report.setupCueReport({ slug: 'cue', key: () => 'pk_test', origin: `http://127.0.0.1:${server.address().port}`, mainWindow: () => null, protect: () => true });
  const answer = await ipcMain.sendReport({ senderFrame: {} }, { description: 'The answer does not come.', screenshots: [] });
  assert.equal(answer.ok, true);
  assert.deepEqual(got, { url: '/api/report', key: 'Bearer pk_test', slug: 'cue', version: '9.9.9', surface: 'in_app' });

  // The menu of the icon, with no page open: cue makes the window, and the page opens when it is ready.
  report.openReport();
  assert.equal(windows.length, 1);
  assert.equal(windows[0].options.skipTaskbar, true);
  windows[0].emit('ready-to-show');
  assert.equal(windows[0].protected, true, 'kept out of captures like cue, also after it is shown');
  ipcMain.emit('publik-report:ready', { sender: windows[0].webContents });
  assert.deepEqual(windows[0].sent, ['publik-report:open']);
  windows[0].emit('closed');
});

test('what the person says, asks or sees never goes into a report: only codes of errors and names of pages', () => {
  report.noteEvent({ level: 'error', event: 'llm_failed', code: 'http_402', msg: 'My salary is 90000', context: { provider: 'publik', mode: 'say' } });
  report.noteEvent({ level: 'error', event: 'llm_failed', code: 'the question was: tell me about Anna', msg: 'x', context: { provider: 'custom' } });
  report.noteEvent({ level: 'info', event: 'app_started' });
  ipcMain.emit('report:page', {}, 'settings keys');
  ipcMain.emit('report:page', {}, 'Interview with Anna');
  ipcMain.emit('report:open');
  const { query } = windows.at(-1);
  assert.deepEqual(query.error, ['llm_failed http_402 publik', 'llm_failed custom']);
  assert.deepEqual(query.page, ['settings keys']);
});

test('the button is directly left of Quit, and the pages before cue\'s bar have it too', () => {
  const { APP_SLUG } = require('../src/publik');
  const page = readSource('renderer/publik-report.js');
  assert.ok(page.includes(`const APP_SLUG = "${APP_SLUG}"`));
  assert.ok(page.includes("'https://publikhq.com/api/report'"));
  assert.match(readSource('renderer/index.html'), /id="report-btn" title="Report a Bug" aria-label="Report a Bug"><\/button>\s*<div class="tb-divider"><\/div>\s*<button class="tb-quit"/);
  assert.match(readSource('renderer/permissions.html'), /PublikReport\.mount\(/);
  assert.match(readSource('src/publik-gate.js'), /PublikReport\.mount\(/);
  assert.match(readSource('src/publik-gate-preload.cjs'), /exposeInMainWorld\("publikReportBridge"/);
  assert.match(readSource('preload.js'), /require\('\.\/src\/report-preload\.cjs'\)/);
});
