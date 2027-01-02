// Test harness only (never merged): cue's real main.js with the two macOS permissions answered as granted, and
// a small door for what a test cannot press (the menu bar item, the question of an assistant).
const { systemPreferences, app, BrowserWindow, ipcMain } = require('electron');
const http = require('http');
if (process.platform === 'darwin') {
  systemPreferences.getMediaAccessStatus = () => 'granted';
  systemPreferences.askForMediaAccess = async () => true;
}
const lab = {};
const link = require('./src/applink'), tray = require('./src/tray');
const startLink = link.startAppLink, makeTray = tray.createCueTray;
link.startAppLink = (deps) => { lab.deps = deps; return startLink(deps); };
tray.createCueTray = (o) => { lab.tray = o; lab.trayHandle = makeTray(o); return lab.trayHandle; };
http.createServer((q, s) => {
  let r = 'ok';
  const u = q.url.slice(1);
  if (u === 'tray?') r = { item: !!lab.trayHandle, protect: lab.tray && lab.tray.protect };
  if (u === 'tray') lab.tray.onShow();
  if (u === 'report') lab.tray.onReport();
  if (u === 'consent') link.requestConsent({ callerName: 'Lab', scope: 'slides', verification: 'none' }, lab.deps).catch(() => {});
  if (u === 'state') { const t = lab.deps.snapshot(); r = { capturing: t.state.capturing }; }
  if (u === 'listen') { if (!(lab.deps.screenMode && lab.deps.screenMode())) r = 'not in screen mode'; else lab.deps.setCapturing(true); }
  if (u === 'listen!') lab.deps.setCapturing(true);
  if (u === 'close-child') for (const w of BrowserWindow.getAllWindows()) if (w.getParentWindow()) w.close();
  if (u === 'quit') setTimeout(() => app.quit(), 50);
  s.end(JSON.stringify(r));
}).listen(8898, '127.0.0.1');
require('./main.js');
