// "Report a Bug" in cue (electron-report.cjs and renderer/publik-report.js are publik's module; this file fits it to cue).
//
// - cue's bar is too small for the page, so the page opens in a window of its own (renderer/report.html). Before
//   cue's bar exists, it opens inside the sign-in window (publik-gate.js) or the permission window.
// - The window is kept out of screen shares like cue's own window: content protection, no taskbar button, not in
//   Alt+Tab or Mission Control, the plain arrow over it. The file box of "Add Screenshot" belongs to the system,
//   and a share shows it, like the box for a résumé.
// - What a person says, sees, asks or writes in cue never goes into a report. The page gets the names of cue's
//   pages (PAGES) and the codes of errors ("llm_failed http_402 publik"), never the text of an error.
const path = require('path');
const { app, BrowserWindow, ipcMain } = require('electron');
const { setupReport, openReport, openWaiting } = require('./electron-report.cjs');
const { fitToWorkArea, pointerWorkArea } = require('./publik-gate');

const PAGES = ['answers', 'bar', 'transcript', 'setup', 'settings keys', 'settings transcription', 'settings resume', 'settings style', 'settings appearance'];
const pages = [];
const errors = [];
let given = {};
let reportWin = null;

const keep = (list, value, most) => {
  if (list[list.length - 1] === value) return;
  list.push(value);
  if (list.length > most) list.shift();
};

/** An event of recordEvent (applink.js): only its codes, and only codes that look like one. */
function noteEvent({ level, event, code, context } = {}) {
  if (level === 'info') return;
  const codes = [event, code, context && context.provider].filter((c) => /^[\w.-]{1,40}$/.test(String(c || '')));
  if (codes.length) keep(errors, codes.join(' '), 5);
}

function openReportWindow() {
  if (process.platform === 'darwin') app.focus({ steal: true }); // an app with no Dock icon does not come forward by itself
  if (reportWin && !reportWin.isDestroyed()) { reportWin.show(); reportWin.focus(); return; }
  const main = given.mainWindow();
  const parent = main && !main.isDestroyed() ? main : null;
  const hidden = given.protect();
  const w = reportWin = new BrowserWindow({
    ...fitToWorkArea(480, 700, pointerWorkArea()), minWidth: 360, minHeight: 400,
    ...(parent ? { parent } : {}), // above cue's bar
    ...(process.platform === 'win32' ? { type: 'toolbar' } : {}), // not in Alt+Tab (main.js createWindow)
    show: false, title: 'Report a Bug', backgroundColor: '#3f3642', autoHideMenuBar: true,
    skipTaskbar: true, minimizable: false, maximizable: false, fullscreenable: false,
    webPreferences: { preload: path.join(__dirname, 'report-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  if (hidden) {
    const keepOut = () => w.setContentProtection(true);
    keepOut();
    w.on('show', keepOut); // Windows: a window that was hidden at the first call is in captures again when it is shown
    if (process.platform === 'darwin') w.setHiddenInMissionControl(true);
  }
  if (parent) w.setAlwaysOnTop(true, 'screen-saver', 1); // the level of cue's bar
  w.setMenuBarVisibility(false);
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.once('ready-to-show', () => { if (!w.isDestroyed()) { w.show(); w.focus(); } });
  w.on('closed', () => { if (reportWin === w) reportWin = null; given.onClosed?.(); });
  w.loadFile(path.join(__dirname, '..', 'renderer', 'report.html'), { query: { page: pages, error: errors, ...(hidden ? { hidden: '1' } : {}) } });
}

/** { slug, key, origin, mainWindow(), protect(), onClosed() }: `protect` is main.js captureProtectionOn. Call it before `ready`. */
function setupCueReport(options) {
  given = options;
  // The taskbar menu (Windows) and the menu of the app's icon (Linux) start cue again with this word. The running
  // cue gets it and opens the page; the second one ends. A second start without the word works as before.
  if (process.platform !== 'darwin' && !app.requestSingleInstanceLock() && process.argv.includes('--report-a-bug')) app.exit(0);
  if (process.platform === 'win32') app.setAppUserModelId('com.cue.overlay'); // electron-builder.cjs appId: the installer gives it to the shortcut
  const test = /^http:\/\/127\.0\.0\.1:\d+$/.test(options.origin || '') ? options.origin : null; // PUBLIK_ORIGIN: tests only
  setupReport({ slug: options.slug, app: 'cue', key: options.key, url: test && `${test}/api/report`, createWindow: openReportWindow });
  ipcMain.on('report:open', openReportWindow);
  ipcMain.on('report:page', (_event, name) => { if (PAGES.includes(name)) keep(pages, name, 8); });
}

module.exports = { setupCueReport, openReport, openWaiting, noteEvent, PAGES };
