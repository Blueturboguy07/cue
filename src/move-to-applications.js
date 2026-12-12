// "Move to Applications" (owner, Dec 12 2026). The signed 0.2.22 build ran from a random App Translocation
// folder when it was not moved into Applications by Finder (for example, opened from Downloads), and macOS
// then asked its screen-picker question again at every start (it keeps that answer per path). So on a Mac,
// when cue runs from any folder other than Applications, it offers to move itself, once per start, with
// "Not now". Electron's app.moveToApplicationsFolder() moves the app (also out of App Translocation), and cue
// starts again from Applications. The sign-in stays: the key and settings live in the user's Library, not in
// the app, and macOS keeps the permissions of the same signed app.
const TEXT = Object.freeze({
  message: 'Move cue to your Applications folder?',
  detail: 'cue runs from another folder now. From Applications, macOS remembers cue\'s screen access between starts, and cue can update itself. Your sign-in stays.',
  move: 'Move to Applications',
  notNow: 'Not now',
  failed: 'cue could not move itself to Applications.',
  // macOS ran cue from a read-only copy (App Translocation): the move copies cue into Applications, and the file
  // that the person opened stays (0.2.23 draft check: ~/Downloads/cue.app stayed). Removing it would need
  // macOS's Downloads-folder access, one more dialog; so the box says it plainly.
  copyStays: 'The copy that you opened stays in its folder. You can move it to the Trash.',
});

/** True when macOS runs this app from an App Translocation folder (a quarantined app that Finder did not move). */
function isTranslocated(bundlePath) {
  return /\/AppTranslocation\//.test(String(bundlePath || ''));
}

/** The box's small text for this start. */
function moveDetail(bundlePath) {
  return isTranslocated(bundlePath) ? `${TEXT.detail} ${TEXT.copyStays}` : TEXT.detail;
}

/** True when the prompt should be offered at this start. */
function shouldOfferMove({ platform, isPackaged, env = {}, inApplications }) {
  if (platform !== 'darwin' || !isPackaged) return false;
  // A build check (PUBLIK_SELF_TEST), a CI job or a test run must never wait on a dialog.
  if (env.PUBLIK_SELF_TEST || env.CI || env.CUE_NO_MOVE_PROMPT) return false;
  return !inApplications;
}

/** Offer the move; resolves true when the move started (cue then quits and starts again from Applications). */
async function offerMoveToApplications({ app, dialog, platform = process.platform, env = process.env, bundlePath = require('path').resolve(process.execPath, '..', '..', '..'), log = () => {} }) {
  let inApplications = true;
  try { inApplications = app.isInApplicationsFolder(); } catch (e) { log(`isInApplicationsFolder: ${e.message}`); return false; }
  if (!shouldOfferMove({ platform, isPackaged: app.isPackaged, env, inApplications })) return false;
  try { app.focus({ steal: true }); } catch { /* best effort: a menu bar app has no Dock icon to bring forward */ }
  const { response } = await dialog.showMessageBox({
    type: 'question', message: TEXT.message, detail: moveDetail(bundlePath),
    buttons: [TEXT.move, TEXT.notNow], defaultId: 0, cancelId: 1, noLink: true,
  });
  if (response !== 0) { log('move to Applications: not now'); return false; }
  try {
    const moved = app.moveToApplicationsFolder();
    log(`move to Applications: ${moved ? 'moved, starting again from Applications' : 'not moved'}`);
    return !!moved;
  } catch (e) {
    log(`move to Applications failed: ${e.message}`);
    await dialog.showMessageBox({ type: 'warning', message: TEXT.failed, detail: `${e.message}\n\nYou can drag cue into the Applications folder in Finder.`, buttons: ['OK'] });
    return false;
  }
}

module.exports = { offerMoveToApplications, shouldOfferMove, isTranslocated, moveDetail, TEXT };
