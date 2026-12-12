// cue's icon in the menu bar (macOS) and the tray (Windows, Linux where a tray exists), owner D1 (Dec 12 2026):
// blind test r2 #18 found that people cannot find Quit, because cue has no Dock, menu bar or tray icon.
//
// - The image is the plain word "cue" (scripts/make-tray-glyphs.py; no drawing, no logo). On macOS it is a
//   template image, which macOS tints for a light or dark menu bar. On Windows and Linux it is white on a dark
//   taskbar or panel and black on a light one.
// - The menu has two items: Show (cue's window, with its panel open) and Quit.
// - No Dock icon: cue is an LSUIElement app (electron-builder.cjs); a menu bar item adds none.
// - Screen shares: on macOS cue_share.node sets the menu bar item's window to NSWindowSharingNone, as
//   setContentProtection does for cue's own window, when the window is protected (not with CUE_NO_PROTECT=1).
//   Windows and Linux draw tray icons in the taskbar or panel itself, which no app can hide from a capture;
//   Windows 10 and 11 put a new tray icon in the hidden overflow area until the person pins it.
const path = require('path');

const TRAY_DIR = path.join(__dirname, 'tray');
const LABELS = Object.freeze({ show: 'Show', quit: 'Quit', tooltip: 'cue' });

/** The image file for this platform; `darkPanel` picks white (true) or black (false) on Windows and Linux. */
function trayImagePath(platform, darkPanel) {
  if (platform === 'darwin') return path.join(TRAY_DIR, 'cueTemplate.png'); // @2x is picked up next to it
  const name = darkPanel ? 'cue-white' : 'cue-black';
  // Linux tray hosts scale the image themselves: give them the sharper 32 px file.
  return path.join(TRAY_DIR, platform === 'linux' ? `${name}@2x.png` : `${name}.png`);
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
 * Create the tray. Every Electron part is passed in (tests use fakes). Returns { tray, setDarkPanel, hideFromCapture }.
 * `macShare` is cue_share.node (null when it is missing: the item then shows in shares; logged).
 */
function createCueTray({ Tray, Menu, nativeImage, platform, protect, macShare = null, darkPanel = true, onShow, onQuit, log = () => {}, later = setTimeout }) {
  const imageFor = (dark) => {
    const image = nativeImage.createFromPath(trayImagePath(platform, dark));
    if (platform === 'darwin' && image && typeof image.setTemplateImage === 'function') image.setTemplateImage(true);
    return image;
  };
  const tray = new Tray(imageFor(darkPanel));
  tray.setToolTip(LABELS.tooltip);
  const menu = Menu.buildFromTemplate([
    { label: LABELS.show, click: () => onShow() },
    { type: 'separator' },
    { label: LABELS.quit, click: () => onQuit() },
  ]);
  tray.setContextMenu(menu);
  // Windows opens a tray menu on a right-click only; a left-click shows the same menu.
  if (platform === 'win32') tray.on('click', () => tray.popUpContextMenu());
  // Linux has no popUpContextMenu; the panel shows the menu on a right-click. A left-click did nothing in the
  // 0.2.23 draft check (Xfce): where the panel reports it, it now shows cue.
  if (platform === 'linux') tray.on('click', () => onShow());

  const hideFromCapture = () => {
    if (platform !== 'darwin' || !protect) return 0;
    if (!macShare || typeof macShare.setStatusItemSharing !== 'function') { log('menu bar item: cue_share.node missing, the item shows in screen shares'); return 0; }
    const n = macShare.setStatusItemSharing(true);
    log(`menu bar item hidden from screen shares (${n} window${n === 1 ? '' : 's'})`);
    return n;
  };
  hideFromCapture();
  // The status bar window can come a moment after the item: set it again then.
  later(hideFromCapture, 500);
  try { const b = tray.getBounds(); log(`tray at ${b.x},${b.y} ${b.width}x${b.height}`); } catch { /* not on every platform */ }
  return { tray, setDarkPanel: (dark) => tray.setImage(imageFor(dark)), hideFromCapture };
}

module.exports = { createCueTray, trayImagePath, windowsTaskbarIsDark, linuxPanelIsDark, LABELS, TRAY_DIR };
