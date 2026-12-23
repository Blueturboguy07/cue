// cue's icon on cue's own windows on Linux (0.2.24 check on a clean Ubuntu machine, Dec 13 2026).
// The panel, the window list and Alt+Tab draw a window's own icon (_NET_WM_ICON). Electron sets none on Linux,
// and cue's window class (MicrosoftEdgeUpdate, from app.setName in main.js) matches no .desktop file, so the
// "Sign in with publik" window showed a generic window icon in the panel. macOS takes the icon from the app
// bundle and Windows from cue.exe: they need nothing here.
const path = require('path');
const fs = require('fs');

// electron-builder.cjs linux.extraResources copies build-resources/icons/128x128.png to resources/cue-icon.png.
// X11 keeps one image per window; 128 px scales down well for the panel and up to the size of a dock.
const FILE = 'cue-icon.png';

function linuxWindowIconPath({ resourcesPath = process.resourcesPath, appDir = null, exists = fs.existsSync } = {}) {
  const candidates = [
    resourcesPath ? path.join(resourcesPath, FILE) : null, // the packed app (.deb, AppImage)
    appDir ? path.join(appDir, 'build-resources', 'icons', '128x128.png') : null, // from source (npm start)
  ].filter(Boolean);
  return candidates.find((p) => { try { return exists(p); } catch { return false; } }) || null;
}

/** Linux only: every new cue window gets the icon. Returns whether the icon is in use. */
function useLinuxWindowIcon({ app, platform = process.platform, iconPath }) {
  if (platform !== 'linux' || !iconPath) return false;
  app.on('browser-window-created', (_event, win) => {
    try { win.setIcon(iconPath); } catch { /* the window is gone already */ }
  });
  return true;
}

module.exports = { FILE, linuxWindowIconPath, useLinuxWindowIcon };
