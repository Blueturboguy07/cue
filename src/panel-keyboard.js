// cue's panel is a helper over another app, like a system palette: a press on its buttons, sliders or drag
// handle leaves the front and the keyboard with the app the person works in (report 92141876). cue gets the
// keyboard when the person presses into a text box of cue, or selects text in it to copy. The next press into
// the other app gives the keyboard back. This uses only the window options of the system: cue reads no keys of
// other apps and changes nothing in them. While cue has the keyboard it is the active app, so the app that lost
// the keyboard is told so, as by every other app.
//
//   macOS: a non-activating panel. It can be the key window only while it has the keyboard.
//     Electron's window type "panel" is only a part of that; cue_share.node (native/mac-share) does the rest.
//   Windows: a window that a press does not activate (WS_EX_NOACTIVATE), again until cue asks for the keyboard.
//   Linux: no change. What a press does there is the choice of the window manager.
const ON_TOP = ['screen-saver', 1]; // the level of cue's panel (main.js createWindow)
const SETTLE_MS = 50; // after a blur: the time in which another window of cue can get the focus
const HAND_BACK_MS = 400; // app.hide() works a moment later: macOS makes the app before cue the active one

/** The BrowserWindow options that make the panel leave the focus where it is. */
function panelWindowOptions(platform) {
  if (platform === 'darwin') return { type: 'panel', focusable: false };
  if (platform === 'win32') return { focusable: false };
  return {};
}

/**
 * `getWindow()`: cue's panel. `cueHasFocus()`: any window of cue has the keyboard. macOS: `activateApp()` makes
 * cue the active app, `hideApp()` is app.hide.
 * `macShare()`: cue_share.node, or null when it is missing (a press on the panel then makes cue the active app).
 * VoiceOver moves the keyboard with its own commands, so the panel accepts it all the time while VoiceOver runs.
 */
function createPanelKeyboard({ platform, getWindow, cueHasFocus, activateApp = () => {}, hideApp = () => {}, macShare = () => null, later = setTimeout }) {
  const managed = platform === 'darwin' || platform === 'win32';
  let dialogs = 0;

  function panel() {
    const w = managed ? getWindow() : null;
    return w && !w.isDestroyed() ? w : null;
  }

  function setFocusable(w, focusable) {
    if (w.isFocusable() === focusable) return;
    if (platform !== 'win32') { w.setFocusable(focusable); return; }
    // Windows: Electron's setFocusable also activates the next window below this one and gives cue a taskbar
    // button. Below the on-top windows, the next one is the app the person is in, so nothing moves. In another
    // moment (the Start menu is open) Windows refuses it and that app flashes in the taskbar: see blurred().
    const onTop = w.isAlwaysOnTop();
    if (onTop) w.setAlwaysOnTop(false);
    w.setFocusable(focusable);
    w.setSkipTaskbar(true);
    if (onTop) w.setAlwaysOnTop(true, ...ON_TOP);
  }

  /** The person wants to type or copy in the panel: give it the keyboard. */
  function take() {
    const w = panel();
    if (!w || w.isFocused()) return;
    setFocusable(w, true);
    if (platform === 'darwin') activateApp(); // a panel would take the keyboard and leave the other app the active one
    w.focus();
  }

  /** The person is in another app: a press on the panel takes nothing again. Not while cue has the keyboard. */
  function settle() {
    const w = panel();
    if (!w) return;
    const share = platform === 'darwin' ? macShare() : null;
    share?.keepOtherAppActive?.();
    if (dialogs || cueHasFocus()) return;
    const hadKeyboard = w.isFocusable();
    setFocusable(w, !!share?.voiceOverOn?.());
    if (hadKeyboard && !w.isFocusable()) share?.forgetKeyboard?.();
  }

  /** A window of cue lost the keyboard. Windows waits until the pointer is on the panel again (main.js mouse:ignore). */
  function blurred() {
    if (platform === 'darwin') later(settle, SETTLE_MS);
  }

  /** cue starts, a window of cue over the panel is closed, or a screen reader comes or goes. */
  function changed() {
    if (managed) later(settle, SETTLE_MS);
  }

  /** A file box of the system over the panel: it belongs to a window with the keyboard, as in every app. */
  async function duringDialog(open) {
    dialogs += 1;
    take();
    try { return await open(); } finally { dialogs -= 1; changed(); }
  }

  /**
   * macOS makes every app that a person starts the active one, and it stays so after its last normal window
   * closes: nobody gets the typed letters then. Hand the front back. The panel itself stays on the screen
   * (Electron's dock.hide marks it as a window that app.hide leaves alone).
   */
  function handBack() {
    if (platform !== 'darwin' || dialogs || cueHasFocus()) return; // app.hide would hide the file box too
    hideApp();
    later(() => macShare()?.unhideQuietly?.(), HAND_BACK_MS);
  }

  /** macOS: the person started cue again. A window of cue that got the keyboard by it keeps it. */
  function startedAgain() {
    if (platform === 'darwin') later(handBack, SETTLE_MS);
  }

  return { take, settle, blurred, changed, duringDialog, handBack, startedAgain };
}

module.exports = { panelWindowOptions, createPanelKeyboard };
