// publik-gate.js — the Electron GateUI of the publik module (publik.js): one small window
// that shows the gate's screens before the app's own window. The module decides the words and
// the buttons; this file only draws them and reports the button pressed.
//
// Why a window and not dialog.showMessageBox: on macOS a message box with no parent window
// runs synchronously and ignores `signal`, so the gate could not continue by itself when the
// sign-in poll succeeds. A BrowserWindow with a three-line preload has no such limit.
//
//   const ui = electronGateUI({ appName: "My app" });
//   const gate = await ensureSignedIn(ui);   // shows the screens, resolves once signed in
//   ui.close();                              // the gate window goes away; open the app's window
//
// Closing the gate window before the gate resolves quits the app: there is no way past it.
const { app, BrowserWindow, ipcMain, shell, screen } = require("electron");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const PRELOAD = join(__dirname, "publik-gate-preload.cjs");
const CHANNEL = "publik-gate:press";
// "Report a Bug", also before the sign-in. The page of this window is a data: address and cannot load a file.
const REPORT = readFileSync(join(__dirname, "..", "renderer", "publik-report.js"), "utf8");

function isPublikPage(url) {
  try { return new URL(url).origin === "https://publikhq.com"; } catch { return false; }
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function page(screen, appName) {
  const buttons = screen.buttons
    .map((b, i) => `<button type="button"${i === 0 ? ' class="primary" autofocus' : ""} data-action="${esc(b.action)}">${esc(b.label)}</button>`)
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${esc(screen.title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font: 15px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Ubuntu, sans-serif;
    color: #1b1b1b; background: #fafafa; -webkit-user-select: none; cursor: default; }
  main { padding: 28px 32px; max-width: 420px; box-sizing: border-box; }
  .app { font-size: 12px; letter-spacing: .06em; text-transform: uppercase; opacity: .55; margin: 0 0 8px; }
  h1 { font-size: 20px; line-height: 1.25; margin: 0 0 10px; }
  p { margin: 0 0 10px; }
  .note { opacity: .7; }
  .buttons { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 20px; }
  button { font: inherit; padding: 8px 16px; border-radius: 8px; border: 1px solid #c8c8c8; background: #fff; color: inherit; cursor: pointer; }
  button:focus-visible { outline: 2px solid #1f6feb; outline-offset: 2px; }
  button.primary { background: #1f6feb; border-color: #1f6feb; color: #fff; }
  @media (prefers-color-scheme: dark) {
    body { color: #ececec; background: #1e1e1e; }
    button { background: #2c2c2c; border-color: #484848; }
    button.primary { background: #2f81f7; border-color: #2f81f7; color: #fff; }
  }
</style></head><body><main>
<p class="app">${esc(appName)}</p>
<h1>${esc(screen.title)}</h1>
<p>${esc(screen.body)}</p>
${screen.note ? `<p class="note">${esc(screen.note)}</p>` : ""}
<div class="buttons">${buttons}</div>
</main><script>${REPORT}</script><script>
  PublikReport.mount({ pages: ["${esc(screen.id)}"], colors: { light: { bg: "#fafafa", surface: "#ededed", text: "#1b1b1b" }, dark: { bg: "#1e1e1e", surface: "#2c2c2c", text: "#ececec", line: "#484848" } } });
  for (const b of document.querySelectorAll("button")) {
    b.addEventListener("click", () => { if (window.publikGate) window.publikGate.press(b.dataset.action); });
  }
</script></body></html>`;
}

/** publik's sign-in window for Google and GitHub: the only address the sign-in view may open. */
function isSignInPopup(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === "https:" && /^(www\.)?publikhq\.com$/.test(u.hostname) && u.pathname === "/signin-popup";
  } catch {
    return false;
  }
}

/** `?signin=popup` tells publik's sign-in page that this view lets it open that window (not the plans page). */
function withPopupSignIn(embedUrl) {
  try {
    const u = new URL(String(embedUrl));
    if (u.pathname.startsWith("/embed/claim/") && !u.searchParams.has("signin")) u.searchParams.set("signin", "popup");
    return u.toString();
  } catch {
    return String(embedUrl);
  }
}

/**
 * The embedded sign-in view: publikhq.com/embed/claim/<CODE> in a window of the app's own, a sheet on
 * `parent`. Nothing leaves it: every new-window request is refused, and its session is in memory only
 * (a partition with no "persist:" prefix). `result` resolves "done" when the page reaches /embed/done
 * (the flow is over: signed in, and the plans were answered or not needed), else "closed".
 * `show: false` keeps the view off screen (the proof script uses it). `modal: false` keeps the view above
 * `parent` without making it a sheet (the main window is an overlay). `hidden`: keepOutOfCaptures.
 */
/**
 * A window size that fits the work area of the screen the pointer is on (blind test r2 #22: the 720 px view
 * on a 1280 x 800 screen put "Skip for now" under the taskbar). `null` bounds: the wanted size.
 */
function fitToWorkArea(width, height, area) {
  if (!area || !area.width || !area.height) return { width, height };
  const MARGIN = 24;
  const w = Math.max(320, Math.min(width, area.width - 2 * MARGIN));
  const h = Math.max(400, Math.min(height, area.height - 2 * MARGIN));
  return { width: w, height: h, x: Math.round(area.x + (area.width - w) / 2), y: Math.round(area.y + (area.height - h) / 2) };
}
/**
 * Bounds for a view of `size` in `area` that leave the rectangle `avoid` (screen coordinates) in view: below it,
 * else above it, else beside it; a smaller height before none at all. null when nothing fits (the caller then
 * centres the view as before). Owner D3 check (Dec 12 2026): the plan page covered cue's "balance is used up" line.
 */
function placeClearOf(size, area, avoid, { gap = 12, margin = 24, minWidth = 320 } = {}) {
  if (!area || !avoid || !area.width || !area.height) return null;
  const top = area.y + margin, bottom = area.y + area.height - margin;
  const left = area.x + margin, right = area.x + area.width - margin;
  const w = Math.max(minWidth, Math.min(size.width, right - left));
  const x = Math.round(Math.min(Math.max(avoid.x + avoid.width / 2 - w / 2, left), right - w));
  const belowTop = Math.round(avoid.y + avoid.height + gap);
  const aboveBottom = Math.round(avoid.y - gap);
  for (const minHeight of [360, 260]) {
    if (bottom - belowTop >= minHeight) return { x, y: belowTop, width: w, height: Math.min(size.height, bottom - belowTop) };
    if (aboveBottom - top >= minHeight) { const h = Math.min(size.height, aboveBottom - top); return { x, y: aboveBottom - h, width: w, height: h }; }
    const h = Math.min(size.height, bottom - top);
    if (h < minHeight) continue;
    const besideRight = Math.round(avoid.x + avoid.width + gap);
    if (right - besideRight >= minWidth) return { x: besideRight, y: top, width: Math.min(w, right - besideRight), height: h };
    const besideLeft = Math.round(avoid.x - gap);
    if (besideLeft - left >= minWidth) { const ww = Math.min(w, besideLeft - left); return { x: besideLeft - ww, y: top, width: ww, height: h }; }
  }
  return null;
}
function pointerWorkArea() {
  try { return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea; } catch { return null; }
}

/**
 * cue is kept out of screen shares (main.js captureProtectionOn): keep a window of it out as well.
 * `captureOptions(true)` goes into its BrowserWindow options, `keepOutOfCaptures(w)` is for the open window.
 */
const captureOptions = (hidden) => (hidden ? { skipTaskbar: true, ...(process.platform === "win32" ? { type: "toolbar" } : {}) } : {}); // type: not in Alt+Tab
function keepOutOfCaptures(w) {
  const keepOut = () => { if (!w.isDestroyed()) w.setContentProtection(true); };
  keepOut();
  w.on("show", keepOut); // Windows: a window that was hidden at the first call is in captures again when it is shown
  if (process.platform === "darwin") w.setHiddenInMissionControl(true);
}

function openSignInView(embedUrl, { parent = null, modal = true, show = true, bounds = null, hidden = false } = {}) {
  let outcome = "closed";
  const area = pointerWorkArea();
  const view = new BrowserWindow({
    // `bounds`: a place chosen by the caller (the plan offer keeps cue's line in view: placeClearOf).
    ...(parent ? { parent, modal } : {}), ...fitToWorkArea(480, 720, area), ...(bounds || {}), minWidth: 320, minHeight: bounds ? Math.min(400, bounds.height) : 400,
    show: false, title: "Sign in with publik", autoHideMenuBar: true, minimizable: false, maximizable: false, fullscreenable: false, ...captureOptions(hidden),
    webPreferences: { partition: "publik-embed", contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  view.setMenuBarVisibility(false);
  if (hidden) {
    keepOutOfCaptures(view);
    // A capture shows the pointer over a hidden window: the plain arrow, as in styles.css (html.capture-protected).
    view.webContents.on("dom-ready", () => { view.webContents.insertCSS("*, *::before, *::after { cursor: default !important; }").catch(() => {}); });
  }
  // One window may open from the view: publik's own /signin-popup, for "Continue with Google" and
  // "Continue with GitHub" (those two refuse to show in an embedded page). It is a child of the view, it keeps
  // its session in memory only, and nothing may open from it. Every other request is refused.
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (!isSignInPopup(url)) return { action: "deny" };
    return {
      action: "allow",
      overrideBrowserWindowOptions: {
        parent: view, modal: false, ...fitToWorkArea(500, 680, area), minWidth: 320, minHeight: 400,
        title: "Sign in with publik", autoHideMenuBar: true, minimizable: false, maximizable: false, fullscreenable: false, ...captureOptions(hidden),
        webPreferences: { partition: "publik-embed", contextIsolation: true, nodeIntegration: false, sandbox: true },
      },
    };
  });
  view.webContents.on("did-create-window", (child) => {
    child.setMenuBarVisibility(false);
    if (hidden) keepOutOfCaptures(child);
    child.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    child.webContents.on("will-navigate", (e, url) => { if (!/^https:\/\//i.test(String(url))) e.preventDefault(); });
  });
  // Only web pages load here: a link with another scheme cannot start another app.
  view.webContents.on("will-navigate", (e, url) => { if (!/^https:\/\//i.test(String(url))) e.preventDefault(); });
  const seen = (url) => {
    if (isPublikPage(url) && new URL(url).pathname.startsWith("/embed/done")) {
      outcome = "done";
      // A moment for the "You are signed in" words, then the sheet goes.
      setTimeout(() => { if (!view.isDestroyed()) view.close(); }, 900);
    }
  };
  view.webContents.on("did-navigate", (_e, url) => seen(url));
  view.webContents.on("did-navigate-in-page", (_e, url) => seen(url));
  if (show) view.once("ready-to-show", () => { if (!view.isDestroyed()) view.show(); });
  const result = new Promise((resolve) => view.on("closed", () => resolve(outcome)));
  view.loadURL(withPopupSignIn(embedUrl)).catch(() => { if (!view.isDestroyed()) view.close(); });
  return { view, result };
}

/**
 * The GateUI. `show(screen, signal)` draws the screen and resolves with the action of the
 * button pressed; when `signal` aborts (the poll saw the sign-in), the promise stays pending
 * and the next `show` replaces the screen. `close()` ends the gate and closes the window.
 */
function electronGateUI({ appName = app.getName(), width = 480, height = 380 } = {}) {
  let win = null;
  let done = false;
  let pending = null;

  function create() {
    win = new BrowserWindow({
      width, height, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      show: false, title: "Sign in with publik", autoHideMenuBar: true,
      webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    win.setMenuBarVisibility(false);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.once("ready-to-show", () => { if (win && !win.isDestroyed()) win.show(); });
    // A first paint that never comes (a slow renderer) must not hide the gate for good.
    setTimeout(() => { if (win && !win.isDestroyed() && !win.isVisible()) win.show(); }, 2000).unref?.();
    win.on("closed", () => {
      win = null;
      if (!done) app.quit(); // there is no way past the gate
    });
  }

  function onPress(event, action) {
    if (!win || event.sender !== win.webContents || !pending) return;
    const resolve = pending;
    pending = null;
    resolve(String(action));
  }
  ipcMain.on(CHANNEL, onPress);

  return {
    show(screen, signal) {
      if (!win) create();
      return new Promise((resolve) => {
        pending = resolve;
        signal.addEventListener("abort", () => { if (pending === resolve) pending = null; }, { once: true });
        win.setTitle(screen.title);
        win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page(screen, appName))}`).catch(() => {});
      });
    },
    openUrl(url) {
      return shell.openExternal(String(url));
    },
    /**
     * Sign in with publik INSIDE the app: the embedded page in a sheet on the gate window.
     * Resolves "done" when the page reaches /embed/done, "closed" when the person closes it.
     */
    signIn(embedUrl) {
      if (!win) create();
      return openSignInView(embedUrl, { parent: win }).result;
    },
    close() {
      done = true;
      pending = null;
      ipcMain.removeListener(CHANNEL, onPress);
      if (win && !win.isDestroyed()) win.close();
      win = null;
    },
  };
}

module.exports = { electronGateUI, openSignInView, keepOutOfCaptures, fitToWorkArea, pointerWorkArea, placeClearOf };
