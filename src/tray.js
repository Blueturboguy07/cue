// cue's icon in the menu bar (macOS) and the tray (Windows, Linux where a tray exists), owner D1 (Dec 12 2026):
// blind test r2 #18 found that people cannot find Quit, because cue has no Dock, menu bar or tray icon. The
// owner's condition: the icon must not show in a screen share.
//
// - The image is the plain word "cue" (scripts/make-tray-glyphs.py; no drawing, no logo). On macOS it is a
//   template image, which macOS tints for a light or dark menu bar. On Windows and Linux it is white on a dark
//   taskbar or panel and black on a light one.
// - The menu: Show (cue's window, with its panel open), Report a Bug (src/report.js) and Quit.
// - No Dock icon: cue is an LSUIElement app (electron-builder.cjs); a menu bar item adds none.
// - Screen shares. "protect" is true when cue's own window is kept out of captures (main.js
//   captureProtectionOn: macOS and Windows, not with CUE_NO_PROTECT=1; never on Linux, where screen shares
//   show cue's window too). While protect is true:
//   - macOS: the item starts with no image and no tooltip (nothing to see). cue_share.node sets its window to
//     NSWindowSharingNone and asks the window server whether that window is out of captures. Only then does
//     the item get the word "cue". If the window server does not confirm it (macOS 26 draws menu bar items
//     outside the app: the 0.2.23 draft check saw "cue" in captures with protection on), the item is removed.
//   - Windows: no tray icon. The taskbar draws it, and every capture shows the taskbar.
//   Quit then stays in cue's own window (the x in the top bar) and on Cmd/Ctrl+Shift+X; the welcome names both.
//   Windows 10 and 11 put a new tray icon in the hidden overflow area until the person pins it.
const path = require('path');

const TRAY_DIR = path.join(__dirname, 'tray');
const LABELS = Object.freeze({ show: 'Show', report: 'Report a Bug', quit: 'Quit', tooltip: 'cue' });

/** The image file for this platform; `darkPanel` picks white (true) or black (false) on Windows and Linux. */
function trayImagePath(platform, darkPanel) {
  if (platform === 'darwin') return path.join(TRAY_DIR, 'cueTemplate.png'); // @2x is picked up next to it
  const name = darkPanel ? 'cue-white' : 'cue-black';
  // Linux tray hosts scale the image themselves: give them the sharper 32 px file.
  return path.join(TRAY_DIR, platform === 'linux' ? `${name}@2x.png` : `${name}.png`);
}

/** Whether cue makes a tray icon at all: not on Windows while cue's window is hidden from captures. */
function trayAllowed({ platform, protect }) {
  return !(platform === 'win32' && protect);
}

/** `reg query` output for SystemUsesLightTheme → true when the Windows taskbar is dark (the default). */
function windowsTaskbarIsDark(regOutput) {
  const m = /SystemUsesLightTheme\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(String(regOutput || ''));
  return m ? parseInt(m[1], 16) === 0 : true;
}

/**
 * Linux: most desktops draw a dark panel whatever the app theme (GNOME's top bar, Xfce, Cinnamon, MATE,
 * Budgie, Pantheon). The 0.2.23 draft check saw a black "cue" on the dark Xfce panel of a light theme. Only
 * KDE Plasma follows its colour scheme, so there the theme decides; everywhere else the text is white.
 */
function linuxPanelIsDark({ desktop = '', prefersDark = false } = {}) {
  if (/kde|plasma/i.test(String(desktop))) return prefersDark;
  return true;
}

/**
 * Create the tray, or null when trayAllowed says no. Every Electron part is passed in (tests use fakes).
 * Returns { tray, setDarkPanel, isRemoved }. `macShare` is cue_share.node (null when it is missing: a
 * protected macOS item is then removed). `onRemoved(reason)` runs when a protected macOS item is removed.
 */
function createCueTray({ Tray, Menu, nativeImage, platform, protect, macShare = null, darkPanel = true, onShow, onReport, onQuit, onRemoved = () => {}, log = () => {}, later = setTimeout }) {
  if (!trayAllowed({ platform, protect })) {
    log('no tray icon: the taskbar shows in every capture, and cue is hidden from captures');
    return null;
  }
  const imageFor = (dark) => {
    const image = nativeImage.createFromPath(trayImagePath(platform, dark));
    if (platform === 'darwin' && image && typeof image.setTemplateImage === 'function') image.setTemplateImage(true);
    return image;
  };
  // macOS while protected: nothing to see until the window server confirms that captures leave the item out.
  const guarded = platform === 'darwin' && !!protect;
  let dark = darkPanel;
  let confirmed = !guarded;
  let removed = false;
  // A clear image of the glyph's size, so the item and its window have their real size before the check.
  const blank = () => {
    try { return nativeImage.createFromBitmap(Buffer.alloc(26 * 16 * 4), { width: 26, height: 16 }); } catch { return nativeImage.createEmpty(); }
  };
  const tray = new Tray(guarded ? blank() : imageFor(dark));
  if (!guarded) tray.setToolTip(LABELS.tooltip); // a tooltip is a window of its own, which captures show
  const menu = Menu.buildFromTemplate([
    { label: LABELS.show, click: () => onShow() },
    { label: LABELS.report, click: () => onReport() },
    { type: 'separator' },
    { label: LABELS.quit, click: () => onQuit() },
  ]);
  tray.setContextMenu(menu);
  // Windows opens a tray menu on a right-click only; a left-click shows the same menu.
  if (platform === 'win32') tray.on('click', () => tray.popUpContextMenu());
  // Linux has no popUpContextMenu; the panel shows the menu on a right-click. A left-click did nothing in the
  // 0.2.23 draft check (Xfce): where the panel reports it, it now shows cue.
  if (platform === 'linux') tray.on('click', () => onShow());

  const remove = (reason) => {
    if (removed) return;
    removed = true;
    try { tray.destroy(); } catch { /* already gone */ }
    log(`menu bar item removed while cue is hidden from screen shares: ${reason}`);
    onRemoved(reason);
  };
  // Set "out of captures" on the item's window and ask the window server. The status bar window can come a
  // moment after the item, so a first "none listed" waits 500 ms once.
  const confirm = (lastTry) => {
    if (removed) return;
    if (!macShare || typeof macShare.setStatusItemSharing !== 'function' || typeof macShare.statusItemsHiddenFromCapture !== 'function') {
      remove('cue_share.node is missing');
      return;
    }
    let listed = 0;
    try {
      macShare.setStatusItemSharing(true);
      listed = macShare.statusItemsHiddenFromCapture();
    } catch (e) {
      remove(`cue_share.node failed: ${e.message}`);
      return;
    }
    if (listed > 0) {
      if (!confirmed) {
        confirmed = true;
        tray.setImage(imageFor(dark));
        // The image can give the item a new size: set and ask once more.
        macShare.setStatusItemSharing(true);
        if (macShare.statusItemsHiddenFromCapture() <= 0) { remove('the window server shows the item in captures after the image'); return; }
      }
      log(`menu bar item hidden from screen shares (window server: ${listed} window${listed === 1 ? '' : 's'})`);
      return;
    }
    if (listed === 0 && !lastTry) { later(() => confirm(true), 500); return; }
    remove(listed < 0 ? 'the window server shows the item in captures' : 'macOS draws the item outside cue (no status window of cue in the window list)');
  };
  if (guarded) confirm(false);
  try { const b = tray.getBounds(); log(`tray at ${b.x},${b.y} ${b.width}x${b.height}`); } catch { /* not on every platform */ }
  return {
    tray,
    isRemoved: () => removed,
    setDarkPanel: (value) => { dark = value; if (!removed && confirmed) tray.setImage(imageFor(dark)); },
  };
}

module.exports = { createCueTray, trayAllowed, trayImagePath, windowsTaskbarIsDark, linuxPanelIsDark, LABELS, TRAY_DIR };
