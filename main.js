const { app, BrowserWindow, ipcMain, globalShortcut, screen, session, desktopCapturer, shell, dialog, systemPreferences, clipboard, Menu, Tray, nativeImage, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const store = require('./src/store');
const { captureScreenshot } = require('./src/screen');
const { createSTT } = require('./src/stt');
const { UtteranceBatcher, DEFAULT_MIN_GAP_MS } = require('./src/publik-stt-batcher');
const { parseDocumentFile } = require('./src/resume');
const { createLLM, normalizeProviderName, plainGoogleRefusal } = require('./src/llm');
const { giveUpTimer } = require('./src/give-up');
const { checkOwnKey } = require('./src/own-key-check');
const { MODES, SCREEN_MODES } = require('./src/prompts');
const { rms16 } = require('./src/wav');
const { createStreamingSTT } = require('./src/stt-streaming');
const { AdaptiveVAD, AudioRingBuffer } = require('./src/vad');
const { buildInterviewContext, detectCategory } = require('./src/interview-context');
const appLink = require('./src/applink');
const { startAppLink, stopAppLink, appLinkConsentState, revokeAppLinkCaller } = appLink;
const publik = require('./src/publik-ui');
// The one publik module (src/publik.js): the sign-in gate at start-up, this
// computer's key, GET /wallet and usage telemetry. Only this process holds
// the key. The gate window is src/publik-gate.js.
const publikModule = require('./src/publik');
const { electronGateUI, openSignInView, placeClearOf } = require('./src/publik-gate');
const cueTray = require('./src/tray');
const panelSize = require('./src/panel-size');
const { offerMoveToApplications } = require('./src/move-to-applications');
// "Report a Bug": the button in cue's bar, the tray menu, the taskbar menu (Windows) and the page's window.
const report = require('./src/report');
const { panelWindowOptions, createPanelKeyboard } = require('./src/panel-keyboard');
// Every event also gives its codes (never its text) to a bug report.
function recordEvent(event) { report.noteEvent(event); return appLink.recordEvent(event); }
// Signed self-updates from publik's update feed (publik-updater.cjs, docs/updates.md).
const { startUpdates } = require('./publik-updater.cjs');
// What this build can do: `available` is true when the build carries a publik
// app token (release.yml bakes it into src/publik-build.json; PUBLIK_APP_TOKEN
// in the environment also counts) or PUBLIK_API_KEY is set for development.
const publikBuild = {
  available: publikModule.hasAppToken() || !!process.env.PUBLIK_API_KEY,
  baseUrl: publikModule.DEFAULT_BASE_URL,
  disclosureVersion: 1
};
const { createMeetingStore } = require('./src/meetings');
const { createMeetingMemory } = require('./src/meeting-memory');
const {
  hashRGBA,
  shouldEmitSlide,
  createSlideStore,
  clampSlidesConfig,
  buildSlideSystem,
  buildSlideUser,
  DEFAULT_STABLE_REQUIRED
} = require('./src/slides');

// macOS system-audio loopback (the "them" channel via getDisplayMedia) does not
// start on Electron 31–38 unless these Chromium features are enabled; without
// them getDisplayMedia rejects with "Error starting capture" and meeting audio
// silently never works. Electron 39+ wires this up itself, where this is a
// harmless no-op. Must run before app is ready.
if (process.platform === 'darwin') {
  app.commandLine.appendSwitch('enable-features', 'MacLoopbackAudioForScreenShare,MacSckSystemAudioLoopbackOverride');
}

// Linux Wayland / Ozone native rendering configuration. Without this, Electron
// falls back to XWayland even on a native Wayland session; 'auto' picks Wayland
// when available and X11 otherwise. Harmless no-op on X11-only sessions.
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-features', 'UseOzonePlatform,WaylandWindowDecorations');
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
}
const { WhisperModelManager } = require('./src/whisper-model-manager');
const { requireWhisperModel } = require('./src/whisper-model-catalog');
const { locateWhisperRuntime } = require('./src/whisper-runtime');
const { LocalWhisperTranscriber } = require('./src/local-whisper-transcriber');

let win = null;
// Which global shortcuts cue actually holds. `globalShortcut.register` returns
// false when another application already owns the combination, and nothing used
// to look at that — so the only symptom was a key that did nothing. Iris reads
// this and can say which key is taken instead of guessing from a screenshot.
const shortcutState = { assist: false, say: false, leetcode: false, quit: false };
const isMac = process.platform === 'darwin';
const isWindows = process.platform === 'win32';
const isLinux = process.platform === 'linux';
// Linux: cue's icon on every cue window (panel, window list, Alt+Tab). src/window-icon.js says why.
const windowIcon = require('./src/window-icon');
windowIcon.useLinuxWindowIcon({ app, iconPath: isLinux ? windowIcon.linuxWindowIconPath({ appDir: __dirname }) : null });

// -------- Windows version helpers --------
// WDA_EXCLUDEFROMCAPTURE (setContentProtection) requires Windows 10 build 19041+.
// os.release() returns the NT kernel version e.g. "10.0.19041" or "10.0.22000" (Win11).
function getWindowsBuild() {
  if (!isWindows) return 0;
  const parts = os.release().split('.').map(Number);
  return parts[2] || 0; // third segment is the build number
}
const WIN_BUILD = getWindowsBuild();
const WIN_SUPPORTS_CONTENT_PROTECTION = !isWindows || WIN_BUILD >= 19041;

// WDA_EXCLUDEFROMCAPTURE (win.setContentProtection(true)) is documented to
// exclude a window's content from third-party capture surfaces (BitBlt,
// PrintWindow, DXGI Desktop Duplication, screen recording / screen share)
// WITHOUT touching the live composited image on an ordinary, physically
// scanned-out desktop session — the user still sees the window fine. But on
// a Windows session whose own visible surface is ITSELF a remoted or
// composited pipeline — a Remote Desktop (RDP) connection, a Windows 365 /
// Cloud PC session, most VM consoles, a CI runner's virtual desktop — the
// same flag has been observed to make the window render nothing at all, to
// the user as much as to any capture tool (see
// cue-windows-overlay-not-visible-for-mic-grant: PrintWindow(PW_RENDERFULLCONTENT)
// sampled zero color variance, and a full-desktop screenshot showed the
// always-on-top window occluding nothing, only ever reproduced with
// protection on and never with it off). Windows sets the SESSIONNAME
// environment variable to exactly "Console" for a locally-attached
// interactive session; every remoted session gets a different value
// (e.g. "RDP-Tcp#3"), and a non-interactive/service context has none at
// all. Anything other than a confirmed local console session is treated as
// unsafe to protect: a window the user can see (even if a screen-share
// viewer also could) is strictly better than a window that is invisible to
// everyone, including the user trying to grant it microphone access.
const WIN_IS_LOCAL_CONSOLE_SESSION = !isWindows || process.env.SESSIONNAME === 'Console';

// Whether cue's window is kept out of captures (createWindow): on macOS, and on a local Windows console session
// of build 19041 or later; never with CUE_NO_PROTECT=1 and never on Linux (screen shares show cue there).
function captureProtectionOn() {
  return !process.env.CUE_NO_PROTECT && WIN_IS_LOCAL_CONSOLE_SESSION && !isLinux && WIN_SUPPORTS_CONTENT_PROTECTION;
}
// Who has the keyboard: the app the person is in, or cue's panel (src/panel-keyboard.js says when).
let macShareFile; // cue_share.node, loaded at the first use
const panelKeyboard = createPanelKeyboard({
  platform: process.platform,
  getWindow: () => win,
  cueHasFocus: () => !!BrowserWindow.getFocusedWindow(),
  activateApp: () => app.focus({ steal: true }),
  hideApp: () => app.hide(),
  macShare: () => (macShareFile === undefined ? (macShareFile = loadMacShare()) : macShareFile),
});
app.on('browser-window-blur', panelKeyboard.blurred);
app.on('accessibility-support-changed', panelKeyboard.changed);
report.setupCueReport({
  slug: publikModule.APP_SLUG, key: () => publikModule.readCredential()?.key, origin: process.env.PUBLIK_ORIGIN,
  mainWindow: () => win, protect: captureProtectionOn, onClosed: () => { panelKeyboard.changed(); panelKeyboard.handBack(); },
});
// Tells the main window's page (preload.js cue.captureProtected) that cue is kept out of captures.
const CAPTURE_PROTECTED_ARG = '--cue-capture-protected';

let permWin = null;
// Windows never blocks startup on an unresolved permission (see app.whenReady()
// below), so launchApp() can already have run once by the time the user grants
// access and clicks Continue in the gate window (permissions:continue also
// calls launchApp()). Without this guard the second call re-creates the main
// BrowserWindow (createWindow() has no existing-window check), re-registers
// global shortcuts and re-starts the applink server -- a real, reachable
// regression, not a hypothetical.
let appLaunched = false;

// -------- capture / transcript state --------
const state = { capturing: false, busy: false, transcribing: { you: false, them: false } };
let sttDisabled = false; // set when the key can't reach any speech model (stops retry spam)
// Transcription stopped for good while the session goes on: the header must say so, not "Transcription
// running" (blind test r2 #44, r2b #11: it said "running" for minutes after "Transcription stopped").
function stopTranscriptionForGood() {
  sttDisabled = true;
  if (state.capturing) send('stt:status', { provider: 'cloud', status: 'stopped' });
}
const buffers = { you: [], them: [] };
const publikSttBatchers = { you: new UtteranceBatcher(), them: new UtteranceBatcher() };
const sttInFlight = { you: Promise.resolve(null), them: Promise.resolve(null) }; // the channel's transcription request, if any
let sttSession = 0; // one per listening session; a piece only ever joins the session it was heard in
let stopFlush = null; // the stop flush still running: { session, cancelled }
const STOP_FLUSH_MS = 40000; // the stop flush starts no request after this
const lastSttText = { you: '', them: '' }; // the channel's latest text, whisper context for a piece after a cut
let sttSessionShown = false; // the current session has shown text (an old session's late text then waits no more)
const NEW_SESSION_FIRST = { message: 'a new session started first' };
let publikSttNoticeAt = 0; // last "not transcribed" notice for a lost piece (passing publik error)
const transcript = []; // { channel, text, ts } — capped at MAX_TRANSCRIPT_TURNS
const MAX_TRANSCRIPT_TURNS = 200; // ~30–40 minutes of conversation at normal pace
let meetingMemory = null; // persists the transcript per meeting + notes; see src/meeting-memory.js
let restoredTurns = []; // turns of an interrupted meeting resumed at launch, replayed to the renderer once
// -------- slides state (memory-only, never written to disk) --------
let slideStore = createSlideStore({ maxSlides: 50 });
let slideTimer = null;
let slideLastHash = null;
let slideStableCount = 0;
let slideBusy = false;
let slideDisabled = false; // set when the chat key rejects slide captions (stops cost spam)
let slideTxCursor = 0; // transcript.length at last emitted slide
const FLUSH_MS = 900;
const STREAM_INACTIVITY_MS = 25000; // abort a stalled LLM stream so state.busy can't wedge forever
const THINKING_PING_MS = 5000; // at most one "Thinking…" signal to the renderer per 5 s
const MIN_BYTES = Math.floor(16000 * 2 * 0.12); // ~0.12s
const RMS_GATE = 180;
let flushTimer = null;
let whisperModelManager = null;
let localWhisperTranscriber = null;
let activeWhisperModelId = null;
let desiredCaptureState = false;
let captureTransition = Promise.resolve(false);

// -------- streaming STT state --------
let streamingSTT = { you: null, them: null }; // streaming STT instances per channel
let streamingMode = false; // true when using WebSocket streaming STT
const vad = {
  you: new AdaptiveVAD({
    onsetThreshold: 220,
    offsetThreshold: 130,
    silenceFrames: 18,       // ~540ms silence before end
    onSpeechStart: () => send('vad:state', { channel: 'you', speaking: true }),
    onSpeechEnd: (dur) => send('vad:state', { channel: 'you', speaking: false, durationMs: dur })
  }),
  them: new AdaptiveVAD({
    onsetThreshold: 200,
    offsetThreshold: 120,
    silenceFrames: 20,       // ~600ms for remote audio (more forgiving)
    onSpeechStart: () => send('vad:state', { channel: 'them', speaking: true }),
    onSpeechEnd: (dur) => send('vad:state', { channel: 'them', speaking: false, durationMs: dur })
  })
};
// Pre-speech ring buffers (300ms) so we never clip the start of a word
const ringBuffers = {
  you: new AudioRingBuffer(300, 16000),
  them: new AudioRingBuffer(300, 16000)
};

function pushTranscript(turn) {
  transcript.push(turn);
  if (transcript.length > MAX_TRANSCRIPT_TURNS) transcript.splice(0, transcript.length - MAX_TRANSCRIPT_TURNS);
  if (meetingMemory) meetingMemory.onTurn(turn);
}

function send(channel, data) { if (win && !win.isDestroyed()) win.webContents.send(channel, data); }

function getWhisperRuntime() {
  return locateWhisperRuntime({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    platform: process.platform,
    architecture: process.arch,
    environment: process.env
  });
}

function publishTranscript(channel, text) {
  if (!text || !text.trim()) return;
  const turn = { channel, text: text.trim(), ts: Date.now() };
  pushTranscript(turn);
  send('transcript', turn);
  send('stt:final', { channel, text: turn.text });
}

async function startLocalWhisper(settings) {
  if (!whisperModelManager) throw new Error('The local Whisper model manager is not ready.');
  const localSettings = settings.localWhisper || {};
  const model = requireWhisperModel(localSettings.modelId || 'base.en');
  const runtime = getWhisperRuntime();
  if (!runtime.available) throw new Error(runtime.message);
  activeWhisperModelId = model.id;
  let transcriber = null;
  try {
    const modelPath = await whisperModelManager.verifyInstalledModel(model.id).catch((error) => {
      if (error.code === 'ENOENT') {
        throw new Error(`Download the ${model.id} model in Settings → Audio before listening.`);
      }
      throw error;
    });

    transcriber = new LocalWhisperTranscriber({
      sessionOptions: {
        executablePath: runtime.executablePath,
        runtimeDirectory: runtime.runtimeDirectory,
        modelPath,
        language: model.englishOnly ? 'en' : (localSettings.language || 'auto'),
        threads: Number(localSettings.threads) || 0,
        tinydiarize: model.tinydiarize
      },
      onTranscript: publishTranscript,
      onSpeechState: (channel, speaking, durationMs) => {
        send('vad:state', { channel, speaking, durationMs });
      },
      onStatus: (status) => send('stt:status', { provider: 'local', ...status }),
      onError: (error) => {
        sttDisabled = true;
        console.log('[local-whisper] error', error && error.message);
        send('stt:status', { provider: 'local', status: 'error' });
        send('status', { message: `Local transcription error: ${error.message}. Audio was not sent to a cloud fallback.` });
      }
    });

    localWhisperTranscriber = transcriber;
    await transcriber.start();
  } catch (error) {
    if (localWhisperTranscriber === transcriber) localWhisperTranscriber = null;
    activeWhisperModelId = null;
    if (transcriber) await transcriber.forceStop().catch(() => {});
    throw error;
  }
}

async function getWhisperOverview() {
  if (!whisperModelManager) throw new Error('The local Whisper model manager is not ready.');
  const runtime = getWhisperRuntime();
  const models = await whisperModelManager.listModels();
  return {
    runtime: {
      available: runtime.available,
      version: runtime.version,
      target: runtime.target,
      message: runtime.message || null
    },
    models
  };
}

// -------- window --------
// The window has a transparent, click-through strip on each side of the main column so
// the history sidebar can slide out left or right. The panel takes its width from the
// window (styles.css); src/panel-size.js has the numbers that both must share. Saved
// windowX is the main column's x, not the window's.
const WINDOW_TITLE = 'cue';
let panelWish = { w: null, h: null }; // what the person dragged; null = the normal size
let panelNow = { w: panelSize.NORMAL_W, h: null }; // the wish on the screen of now
let panelScreen = ''; // the screen that the panel is on (panelSize.screenKey)

// 'meeting' (cue as it always was) or 'screen': only the question box and the answer, and cue does not listen.
function panelMode() { return store.getSettings().panelMode === 'screen' ? 'screen' : 'meeting'; }

function columnPlace() {
  const [x, y] = win.getPosition();
  return { x: x + panelSize.SIDE_W, y };
}

function saveWindowPosition() {
  if (!win || win.isDestroyed()) return;
  const { x, y } = columnPlace();
  store.setSettings({ windowX: x, windowY: y, windowScreen: panelScreen });
}

// The height goes to the page as a number (null = as high as the answer); the width is the window's.
function sendPanelSize() {
  send('panel:size', { h: panelNow.h, normal: panelWish.w === null && panelWish.h === null, mode: panelMode() });
}

// The wish again on the screen where the panel is now: after a drag to another screen, and when a screen goes
// away or changes its resolution or scale. A panel that fits stays where it is.
function refitPanel({ screenChanged = false } = {}) {
  if (!win || win.isDestroyed()) return;
  const at = columnPlace();
  const display = screen.getDisplayMatching(panelSize.panelRect(at, panelNow));
  const size = panelSize.fit(panelWish, display.workArea, panelMode());
  const same = size.w === panelNow.w && size.h === panelNow.h;
  panelScreen = panelSize.screenKey(display);
  panelNow = size;
  const to = same && !screenChanged ? at : panelSize.place(at, size, display.workArea);
  win.setBounds(panelSize.windowBounds(to, size, display.workArea));
  sendPanelSize();
}

let screenChangeTimer = null;
function watchScreens() {
  const changed = () => {
    clearTimeout(screenChangeTimer);
    // The system moves windows itself first. Only a screen that is really another one counts: the Dock or the
    // taskbar that comes and goes is no reason to move cue.
    screenChangeTimer = setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      const display = screen.getDisplayMatching(panelSize.panelRect(columnPlace(), panelNow));
      if (panelSize.screenKey(display) !== panelScreen) refitPanel({ screenChanged: true });
    }, 500);
  };
  screen.on('display-removed', changed);
  screen.on('display-metrics-changed', changed);
}

function createWindow() {
  const savedSettings = store.getSettings();
  panelWish = panelSize.readWish(savedSettings, panelMode());
  const hasPlace = savedSettings.windowX !== null && savedSettings.windowY !== null;
  const savedPlace = hasPlace ? { x: savedSettings.windowX, y: savedSettings.windowY } : null;
  const wanted = panelSize.fit(panelWish, { width: Infinity, height: Infinity }, panelMode());
  const display = savedPlace ? screen.getDisplayMatching(panelSize.panelRect(savedPlace, wanted)) : screen.getPrimaryDisplay();
  const { workArea } = display;
  panelNow = panelSize.fit(panelWish, workArea, panelMode());
  panelScreen = panelSize.screenKey(display);
  // A settings file from before 0.2.38 does not name the screen: its place counts when the panel is still on one.
  const parked = savedSettings.windowScreen
    ? savedSettings.windowScreen === panelScreen
    : hasPlace && savedPlace.x < workArea.x + workArea.width && savedPlace.x + wanted.w > workArea.x;
  const startAt = panelSize.place(savedPlace, panelNow, workArea, { parked });

  const winOptions = {
    ...panelSize.windowBounds(startAt, panelNow, workArea),
    enableLargerThanScreen: true,
    // The panel has no focus while the person works in another app (src/panel-keyboard.js). Without
    // this macOS would drop the first press on it, and a press on the drag handle does nothing.
    acceptFirstMouse: true,
    ...panelWindowOptions(process.platform),
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // The page shows no native tooltips while cue is kept out of captures (renderer/tips.js says why).
      additionalArguments: captureProtectionOn() ? [CAPTURE_PROTECTED_ARG] : []
    }
  };

  // Fix 1: On Windows, set type:'toolbar' which sets WS_EX_TOOLWINDOW.
  // This removes the window from Alt+Tab AND the taskbar entirely.
  // On macOS, this is not needed (dock hiding + Mission Control handle it).
  if (isWindows) {
    winOptions.type = 'toolbar';
  }

  win = new BrowserWindow(winOptions);
  // Windows makes a new window no wider than the screen, and the panel takes its width from the window: with a
  // scale of 150 % or a wide panel it came out too narrow. The same bounds again are taken as they are.
  win.setBounds(panelSize.windowBounds(startAt, panelNow, workArea));
  // An update message waiting for an answer is shown again in a new or reloaded page.
  win.webContents.on('did-finish-load', resendUpdateMessages);

  // Fix 2: Only call setContentProtection if the OS supports it, and only on
  // a session where it will not blank the window out for the user themself
  // (see WIN_IS_LOCAL_CONSOLE_SESSION above — RDP/VM/Cloud-PC-style sessions
  // render a WDA_EXCLUDEFROMCAPTURE window fully invisible, not just hidden
  // from capture). On older builds, or a non-local-console Windows session,
  // we skip it silently and send a warning to the renderer instead.
  const shouldProtect = !process.env.CUE_NO_PROTECT && WIN_IS_LOCAL_CONSOLE_SESSION;
  // captureProtectionOn() below says the same for the tray: keep the two rules together.
  if (shouldProtect) {
    if (isLinux) {
      // setContentProtection has no effect on Linux (no windowing-system-level
      // capture-exclusion primitive it can map to) — skip the no-op call and
      // say so, rather than pretending the window is hidden from screen shares.
      console.log('[cue] Running on Linux: native screen protection (setContentProtection) is not supported and has been skipped.');
    } else if (WIN_SUPPORTS_CONTENT_PROTECTION) {
      win.setContentProtection(true);
    } else {
      // Will notify the renderer after it loads
      console.log(`[cue] Windows build ${WIN_BUILD} < 19041 — setContentProtection not supported. Window may appear in screen shares.`);
    }
  } else if (isWindows && !WIN_IS_LOCAL_CONSOLE_SESSION && !process.env.CUE_NO_PROTECT) {
    console.log(`[cue] Windows session is not a local console session (SESSIONNAME=${process.env.SESSIONNAME}) — skipping setContentProtection so the window stays visible to you. Window may appear in screen shares.`);
  }

  win.setAlwaysOnTop(true, 'screen-saver', 1);
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  if (isMac && typeof win.setHiddenInMissionControl === 'function') win.setHiddenInMissionControl(true);

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  let moveSaveTimer = null;
  win.on('moved', () => {
    clearTimeout(moveSaveTimer);
    moveSaveTimer = setTimeout(saveWindowPosition, 500);
  });

  win.setTitle(WINDOW_TITLE); // set before load

  win.webContents.on('context-menu', (_e, params) => {
    const items = contextMenuFor(params);
    if (!items.length || !win || win.isDestroyed()) return;
    panelKeyboard.take(); // Cut, Copy and Paste act on the window that has the keyboard
    Menu.buildFromTemplate(items).popup({ window: win });
  });
  win.webContents.on('did-finish-load', () => {
    sendPanelSize();
    win.showInactive();
    win.setTitle(WINDOW_TITLE);
    if (restoredTurns.length) {
      // A meeting was in progress when cue last exited: put its transcript back
      // in the sidebar so Recap / Follow-up pick up where the conversation was.
      const turns = restoredTurns;
      restoredTurns = [];
      send('transcript:restore', { turns });
      // The answers of that meeting come back too, in the panel (blind test r2 #10). The status line
      // says exactly what came back.
      const answers = meetingMemory ? meetingMemory.resumedAnswers() : [];
      if (answers.length) send('answers:restore', { answers });
      const ageMin = Math.max(1, Math.round((Date.now() - turns[turns.length - 1].ts) / 60000));
      send('status', { message: resumedMessage(ageMin, turns.length, answers.length) });
    }
    // Warn about missing content protection on old Windows builds
    if (isWindows && shouldProtect && !WIN_SUPPORTS_CONTENT_PROTECTION) {
      send('status', {
        message: `Heads up: your Windows version (build ${WIN_BUILD}) does not support screen-share hiding. Upgrade to Windows 10 build 19041+ or Windows 11 to enable invisibility in screen shares.`
      });
    }
    // Warn when protection was skipped because this is not a local console
    // session (RDP / Cloud PC / VM console) — see WIN_IS_LOCAL_CONSOLE_SESSION.
    if (isWindows && !process.env.CUE_NO_PROTECT && !WIN_IS_LOCAL_CONSOLE_SESSION) {
      send('status', {
        message: 'Heads up: screen-share hiding is off for this session (remote desktop / cloud PC / VM sessions can render the window invisible to you as well when it is on). The window will be visible in screen shares here.'
      });
    }
  });
  win.webContents.once('did-finish-load', () => { panelKeyboard.changed(); panelKeyboard.handBack(); });
  win.webContents.on('render-process-gone', (_e, d) => {
    console.log('[cue] renderer gone', JSON.stringify(d));
    recordEvent({ level: 'fatal', event: 'renderer_gone', code: d && d.reason, msg: 'renderer process ended: ' + JSON.stringify(d), frame: 'BrowserWindow' });
  });
}

// -------- STT flushing (batch mode fallback) --------
// Said once when listening has no transcription path at all. With publik
// selected and connected, src/stt.js transcribes through publik API, so this
// only shows when publik is not set up (or its key was revoked) or another
// provider without an audio key is selected.
function noTranscriptionMessage(settings) {
  const tail = 'Screen and coding features work without it.';
  if (settings.provider === publik.PUBLIK_PROVIDER) {
    return `Listening needs publik API to be connected. Set it up or press Reconnect in Settings, or choose Local transcription. ${tail}`;
  }
  // publik first: it transcribes with no key of the person's own.
  if (publikBuild.available) {
    return `Transcription is off. Switch to publik in Settings to transcribe with no API key. You can also pick Local in Settings › Audio, or add an OpenAI or Groq key. ${tail}`;
  }
  return `Transcription is off. Pick Local in Settings › Audio to transcribe on this computer with no key, or add an OpenAI or Groq key. ${tail}`;
}

async function flushChannel(channel) {
  const busy = state.transcribing[channel];
  const settings = store.getSettings();
  const stt = createSTT(settings);
  const viaPublik = stt.providers[0] === publik.PUBLIK_PROVIDER;
  // Another provider: the audio waits in the buffer while a request is in
  // flight and goes out with the next window.
  if (busy && !viaPublik) return;
  const chunks = buffers[channel];
  buffers[channel] = [];
  const windowPcm = chunks.length ? Buffer.concat(chunks) : null;
  // silence gate: a window that is too short or too quiet is not speech
  const voiced = windowPcm && windowPcm.length >= MIN_BYTES && rms16(windowPcm) >= RMS_GATE ? windowPcm : null;
  let pcm = voiced;
  if (viaPublik) {
    // publik API: whole utterances cut at pauses, so two busy channels stay
    // under the key's 60 requests a minute and a question is never cut inside
    // a word; a sentence reaches whisper within about 10 s of its end
    // (src/publik-stt-batcher.js). The batcher gets the raw window, pauses
    // included: it finds them in 30 ms frames. While this channel's request
    // is in flight, the window still goes in (each pause is found where it
    // is), and nothing is sent: a piece after a pause waits for its own
    // request (0.2.12 smoke: "No." after a 2 s pause was joined to the
    // sentence before it while a slow request ran, and whisper dropped it).
    if (busy) { publikSttBatchers[channel].feed(windowPcm); return; }
    pcm = publikSttBatchers[channel].push(windowPcm);
  } else {
    publikSttBatchers[channel].reset();
  }
  if (!pcm) return;
  // After publik refused for good (balance used up, a refused request), do
  // not send every utterance again; listening resumes on the next start or
  // a Settings save, which clear sttDisabled.
  if (sttDisabled && stt.providers[0] === publik.PUBLIK_PROVIDER) return;

  const session = sttSession;
  // A piece that starts at a cut goes with the text before it, so whisper
  // reads its first words in context (src/stt.js promptWithContext).
  const context = publikSttBatchers[channel].continuesCut(pcm) ? lastSttText[channel] : '';
  const failed = await transcribePiece(channel, pcm, settings, stt, { context, session });
  if (!failed || failed.stale) return;
  // Stopped while it was in flight: the stop flush gives it its one more try.
  if (session !== sttSession || !state.capturing) return;
  failed.handled = true;
  // A passing publik failure: the batcher sends the piece once more, first
  // in line, after the delay; a second failure is final, and said.
  if (!publikSttBatchers[channel].retry(pcm, failed.delayMs)) reportLostAudio(pcm, failed.error);
}

// publik API: busy (429), a server error, or no answer in time (no status)
// is passing; anything else (balance used up, key revoked) is not.
function isPassingSttError(err) {
  return Boolean(err) && (err.status === 429 || !err.status || err.status >= 500);
}

// The wait before the one more try: the gateway's Retry-After (2.5 s to
// 20 s), else 5 s after a 429 (the key allows 60 requests a minute, chat
// included), else the channel's 2.5 s spacing (a 5xx or a timeout).
function sttRetryDelayMs(err) {
  if (err && err.retryAfterMs > 0) return Math.min(Math.max(err.retryAfterMs, DEFAULT_MIN_GAP_MS), 20000);
  return err && err.status === 429 ? 5000 : DEFAULT_MIN_GAP_MS;
}

// Why a piece was lost, as part of a sentence. Not the error's own message:
// a 429 says "Wait 2 seconds and try again", which does not apply to audio
// that is gone (0.2.12 smoke).
function lostAudioReason(err) {
  if (!err) return '';
  if (err === NEW_SESSION_FIRST) return 'a new session started first';
  if (err.status === 429) return 'publik API was busy';
  if (err.status >= 500) return 'publik API had a server error';
  if (!err.status) return 'publik API did not answer in time';
  return String(err.message || '').trim().replace(/[\s.!]+$/, '');
}

// "N s of the meeting were not transcribed": a piece lost after its one
// more try. In a session at most once a minute; at Stop always.
function lostAudioMessage(bytes, err, atStop) {
  const secs = Math.max(1, Math.round(bytes / 32000));
  const reason = lostAudioReason(err);
  const why = reason ? ` because ${reason}` : '';
  return atStop
    ? `The last ${secs} s before Stop were not transcribed${why}.`
    : `${secs} s of the meeting were not transcribed${why}. Listening goes on.`;
}

function reportLostAudio(pcm, err) {
  recordEvent({ level: 'error', event: 'stt_lost', code: err && (err.code || (err.status ? 'http_' + err.status : null)), msg: err && err.message, frame: 'reportLostAudio', context: { bytes: pcm ? pcm.length : 0 } });
  const now = Date.now();
  if (now - publikSttNoticeAt <= 60000) return;
  publikSttNoticeAt = now;
  send('status', { message: lostAudioMessage(pcm ? pcm.length : 0, err, false) });
}

// Transcribes one piece for a channel and publishes its text. A passing
// publik failure is not reported here: it comes back as
// { error, delayMs, pcm, session, context } for the caller to try once more.
// Text for a session that already ended while a newer one runs is never
// published: it comes back as { stale } (nothing from an old session joins
// a new one).
function transcribePiece(channel, pcm, settings, stt, { context = '', session = sttSession } = {}) {
  const run = (async () => {
    state.transcribing[channel] = true;
    try {
      if (!stt.available) {
        if (!sttDisabled) { stopTranscriptionForGood(); send('status', { message: noTranscriptionMessage(settings) }); }
        return null;
      }
      const res = await stt.transcribe(pcm, { context });
      if (session !== sttSession) {
        // Stop, then Start before this text came back: the text is the old
        // session's last words. Shown (and in the notes) while the new
        // session has shown nothing, so the order holds; else said as lost.
        const text = !res.error && res.text ? res.text.trim() : '';
        if (text.length > 1 && !sttSessionShown && !/^[?!.,;:\-…]+$/.test(text)) {
          const turn = { channel, text, ts: Date.now() };
          pushTranscript(turn);
          send('transcript', turn);
          return null;
        }
        return { stale: true, pcm, session, error: res.error || (text ? NEW_SESSION_FIRST : null) };
      }
      if (res.error) {
        if (res.error.provider === publik.PUBLIK_PROVIDER && isPassingSttError(res.error)) {
          return { error: res.error, delayMs: sttRetryDelayMs(res.error), pcm, session, context };
        }
        handleSttError(res.error, settings);
        return null;
      }
      if (res.text && res.text.trim() && res.text.trim().length > 1 && !/^[?!.,;:\-…]+$/.test(res.text.trim())) {
        const turn = { channel, text: res.text.trim(), ts: Date.now() };
        pushTranscript(turn);
        send('transcript', turn);
        lastSttText[channel] = turn.text;
        sttSessionShown = true;
      }
      return null;
    } catch (e) {
      console.log('[stt] error', e && e.message);
      recordEvent({ level: 'error', event: 'stt_failed', msg: e && e.message ? e.message : String(e), frame: 'transcribePiece', context: { channel } });
      return null;
    } finally {
      state.transcribing[channel] = false;
    }
  })();
  sttInFlight[channel] = run.catch(() => null);
  return run;
}

// The meeting notes after a Stop. They wait for the last words, so they hold
// them. "Meeting notes saved (N turns)." is said once, for the last Stop,
// with the turns those notes were written from (0.2.12 smoke: Stop, Start
// and Stop again within 5 s said "(13 turns)" twice, for notes that did not
// hold the last turn).
let notesStatusFor = 0;
function notesAfterStop(memory, lastWords) {
  const stop = ++notesStatusFor;
  return lastWords.then(() => memory.refreshNotes()).then((notes) => {
    if (notes && stop === notesStatusFor) send('status', { message: `Meeting notes saved (${notes.turns} turns).` });
  }).catch(() => {});
}

// A new listening session: nothing held, waiting for a retry or still in
// the stop flush of the last session joins it (a piece that failed after
// Stop came back as the first request of the next session, verify of eee01af).
function startSttSession() {
  sttSession++;
  if (stopFlush) stopFlush.cancelled = true;
  buffers.you = []; buffers.them = [];
  publikSttBatchers.you.reset(); publikSttBatchers.them.reset();
  lastSttText.you = ''; lastSttText.them = '';
  sttSessionShown = false;
}

// The session stopped: what the publik batchers still hold (the sentence
// being spoken at that moment, and audio that arrived since the last flush)
// is taken now, before the buffers are cleared.
function takeHeldAudio() {
  const settings = store.getSettings();
  const stt = createSTT(settings);
  if (stt.providers[0] !== publik.PUBLIK_PROVIDER || sttDisabled) return null;
  const pieces = {};
  for (const channel of ['you', 'them']) {
    const batcher = publikSttBatchers[channel];
    const rest = buffers[channel].length ? Buffer.concat(buffers[channel]) : null;
    buffers[channel] = [];
    // A retry already waiting keeps what is left of its delay (Retry-After),
    // at least the channel's 2.5 s spacing (verify of ba8a0fe: Retry-After
    // 15 s, sent 3 s after the 429 at Stop).
    const now = Date.now();
    pieces[channel] = batcher.flush(rest).map((pcm) => ({
      pcm,
      tried: batcher.wasRetried(pcm) ? 1 : 0,
      delayMs: Math.max(DEFAULT_MIN_GAP_MS, batcher.retryDueAt(pcm) - now),
      continues: batcher.continuesCut(pcm)
    }));
  }
  return { session: sttSession, pieces };
}

// The stop flush. Per channel, in order: the request in flight at Stop
// (when it fails, it gets its one more try here, not in the next session),
// then the held pieces. A passing failure is tried once more after
// sttRetryDelayMs (Retry-After honored up to 20 s), and the next request on
// the channel waits as long. Each try gets a fresh transcriber, so its 30 s
// local back-off never blocks the last words. Bounded by STOP_FLUSH_MS, and
// ended by a new Start. Words lost in the end are named in a notice; the
// meeting notes are written after this.
async function sendHeldAudio(held) {
  if (!held) return;
  const flush = { session: held.session, cancelled: false };
  stopFlush = flush;
  const until = Date.now() + STOP_FLUSH_MS;
  let lostBytes = 0;
  let lastErr = null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await Promise.all(['you', 'them'].map(async (channel) => {
    const queue = [];
    let notBefore = 0;
    const inFlight = await sttInFlight[channel];
    if (inFlight && inFlight.session === held.session && inFlight.pcm && !inFlight.handled) {
      if (inFlight.stale) { if (inFlight.error) { lostBytes += inFlight.pcm.length; lastErr = inFlight.error; } } // no error: no words in it
      else if (inFlight.error) {
        queue.push({ pcm: inFlight.pcm, tried: publikSttBatchers[channel].wasRetried(inFlight.pcm) ? 2 : 1, error: inFlight.error, delayMs: inFlight.delayMs, context: inFlight.context });
        notBefore = Date.now() + inFlight.delayMs;
      }
    }
    queue.push(...held.pieces[channel]);
    for (const item of queue) {
      let done = false;
      while (!done && item.tried < 2 && !flush.cancelled) {
        const wait = Math.max(notBefore, item.tried ? Date.now() + item.delayMs : 0) - Date.now();
        if (wait > 0) {
          if (Date.now() + wait > until) break;
          await sleep(wait);
        }
        if (flush.cancelled || Date.now() > until) break;
        const settings = store.getSettings();
        const context = item.context != null ? item.context : (item.continues ? lastSttText[channel] : '');
        const res = await transcribePiece(channel, item.pcm, settings, createSTT(settings), { context, session: held.session });
        item.tried++;
        if (!res) done = true; // transcribed, or a lasting error already said
        else if (res.stale) { if (res.error) item.error = res.error; else done = true; break; }
        else { item.error = res.error; item.delayMs = res.delayMs; notBefore = Date.now() + res.delayMs; }
      }
      if (!done) { lostBytes += item.pcm.length; lastErr = item.error || lastErr || (flush.cancelled ? NEW_SESSION_FIRST : null); }
    }
  }));
  if (stopFlush === flush) stopFlush = null;
  if (lostBytes) send('status', { message: lostAudioMessage(lostBytes, lastErr, true) });
}

function handleSttError(err, settings) {
  console.log('[stt] error', err.provider, err.status, err.code, err.message);
  // Recorded before the early return, because the second and hundredth
  // occurrence still tell you the state cue is stuck in.
  recordEvent({
    level: 'error',
    event: 'stt_rejected',
    code: err.code || (err.status ? 'http_' + err.status : null),
    msg: err.message,
    frame: 'handleSttError',
    context: { provider: err.provider, status: err.status || null, alreadyDisabled: sttDisabled },
  });
  if (sttDisabled) return;
  if (err.provider === publik.PUBLIK_PROVIDER) {
    // publik API: busy (429), unreachable (5xx, network) or a timeout is
    // passing (after its one more try): say what was lost, at most once a
    // minute, and keep listening. Anything
    // else (balance used up, key revoked, a refused request) stops
    // transcription with the gateway's own sentence and its one button --
    // "update your key" is wrong for a key cue minted.
    const passing = isPassingSttError(err);
    if (passing) { reportLostAudio(null, err); return; }
    stopTranscriptionForGood();
    const stopped = { message: `Transcription stopped: ${err.message}${localSttHint()}`, action: err.action || null };
    send('status', stopped);
    if (err.action) publikHandleErrorAction(err.action, { restoreStatus: stopped });
    return;
  }
  const isQuota = err.status === 429 || err.code === 'RESOURCE_EXHAUSTED' || (err.message && err.message.includes('Quota exceeded'));
  const noAccess = err.status === 403 || err.status === 401 || err.code === 'model_not_found' || isQuota;
  stopTranscriptionForGood(); // stop hammering the API every few seconds
  if (noAccess) {
    send('status', { message: `Transcription off: your ${err.provider} key was rejected or hit a quota limit. Update your key in Settings to resume.` });
  } else {
    send('status', { message: 'Transcription error (' + err.provider + '): ' + ((err.provider === 'gemini' && plainGoogleRefusal(err)) || err.message) });
  }
}

function startFlushLoop() {
  if (flushTimer) return;
  flushTimer = setInterval(() => { flushChannel('you'); flushChannel('them'); }, FLUSH_MS);
}
function stopFlushLoop() { if (flushTimer) { clearInterval(flushTimer); flushTimer = null; } }

// -------- streaming STT setup --------
function initStreamingSTT() {
  const settings = store.getSettings();
  streamingMode = false;

  ['you', 'them'].forEach((channel) => {
    let instance = null; // set below; lets the callbacks tell a stale instance from the live one
    const sttInstance = createStreamingSTT(settings, channel, {
      onTranscript: (ch, text) => {
        if (instance && streamingSTT[ch] !== instance) return; // stale instance after a stop/start

        const turn = { channel: ch, text, ts: Date.now() };
        pushTranscript(turn);
        send('transcript', turn);
        send('stt:final', { channel: ch, text });
      },
      onInterim: (ch, text) => {
        if (instance && streamingSTT[ch] !== instance) return;
        send('stt:interim', { channel: ch, text });
      },
      onError: (err) => {
        // A socket torn down by a quick stop/start can still report an error a
        // moment later; acting on it would kill the sessions that replaced it
        // and start the batch loop alongside them (double transcription).
        if (instance && streamingSTT[channel] !== instance) return;
        console.log('[streaming-stt] error', err.provider, err.message);
        const batchFallbackAvailable = createSTT(settings).available;
        stopStreamingSTT(); // close WebSockets and clear keep-alive intervals
        if (batchFallbackAvailable) {
          send('status', { message: `Streaming transcription (${err.provider}) error: ${err.message}. Falling back to batch mode.` });
          startFlushLoop();
        } else if (!sttDisabled) {
          stopTranscriptionForGood();
          send('status', { message: `Transcription stopped (${err.provider}): ${err.message}. The selected provider has no batch fallback.` });
        }
        streamingMode = false;
      },
      onStatusChange: (ch, status) => {
        send('stt:status', { channel: ch, status });
        if (status === 'connected') {
          console.log(`[streaming-stt] ${ch} channel connected`);
        }
      }
    });

    if (sttInstance.type === 'streaming' && sttInstance.instance) {
      instance = sttInstance.instance;
      streamingMode = true;
      streamingSTT[channel] = instance;
      instance.connect();
    }
  });

  return streamingMode;
}

function stopStreamingSTT() {
  ['you', 'them'].forEach((channel) => {
    if (streamingSTT[channel]) {
      streamingSTT[channel].disconnect();
      streamingSTT[channel] = null;
    }
  });
  streamingMode = false;
}

// -------- slides: auto tracking (opt-in, memory-only) --------
// Cheap hash poll (32px thumbnail) every intervalMs; full-res VLM caption only
// on stable change. Never blocks runFeature (own slideBusy flag). Images are
// never stored — only hash + caption + transcript window.
function getSlidesConfig() {
  return clampSlidesConfig(store.getSettings().slides || {});
}

async function captureHashFrame() {
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: 32, height: 32 }
  });
  if (!sources.length) return null;
  const img = sources[0].thumbnail;
  if (!img || img.isEmpty()) return null;
  const size = img.getSize();
  const bmp = img.toBitmap();
  if (!bmp || !size.width || !size.height) return null;
  return { width: size.width, height: size.height, data: bmp };
}

async function captionSlide(imageDataUrl, transcriptSlice) {
  const settings = store.getSettings();
  const llm = createLLM(settings);
  if (!llm.ready) throw new Error(llm.configurationError || 'Complete the provider settings.');
  // A fixed 25 s total limit (never re-armed). When it gives up, the request
  // is cancelled too, so a long think is not billed for a caption nobody sees.
  const guard = giveUpTimer(STREAM_INACTIVITY_MS, 'slide caption timed out');
  try {
    return await Promise.race([
      llm.stream({
        system: buildSlideSystem(),
        turns: [{ role: 'user', text: buildSlideUser(transcriptSlice) }],
        imageDataUrl,
        maxTokens: 300,
        needsPicture: true,
        // A caption cut at the cap is trimmed and ends with "…", never with
        // the chat answer's "(Cut off: …)" note.
        lengthCut: 'ellipsis',
        signal: guard.signal,
        onToken: () => {},
        onRetry: (r) => recordEvent({ level: 'info', event: 'llm_filter_retry', msg: `${r.from} -> ${r.to}`, frame: 'captionSlide', context: { mode: 'caption', from: r.from, to: r.to, finishReason: r.finishReason } })
      }),
      guard.expired
    ]);
  } finally {
    guard.clear();
  }
}

async function pollSlides() {
  if (!state.capturing || slideBusy || slideDisabled) return;
  const cfg = getSlidesConfig();
  if (!cfg.enabled) return;
  if (slideStore.count() >= cfg.maxSlides) return;
  let frame = null;
  try {
    frame = await captureHashFrame();
  } catch {
    return;
  }
  if (!frame) return;
  const newHash = hashRGBA(frame.width, frame.height, frame.data);
  if (!newHash) return;
  const decision = shouldEmitSlide(slideLastHash, newHash, {
    threshold: cfg.threshold,
    stableCount: slideStableCount,
    requiredStable: DEFAULT_STABLE_REQUIRED
  });
  slideStableCount = decision.stableCount;
  if (!decision.emit) {
    if (slideLastHash && decision.distance != null && decision.distance <= cfg.threshold) slideLastHash = slideLastHash;
    return;
  }
  slideLastHash = newHash;
  slideStableCount = decision.stableCount;
  // Stable change: take one full-res frame and caption it.
  slideBusy = true;
  try {
    const imageDataUrl = await captureScreenshot();
    if (!imageDataUrl) return;
    const txStart = slideTxCursor;
    const txEnd = transcript.length;
    const slice = transcript.slice(txStart, txEnd).slice(-8);
    const caption = (await captionSlide(imageDataUrl, slice) || '').trim();
    if (!caption) return;
    const slide = slideStore.add({ hash: newHash, caption, txStart, txEnd });
    slideTxCursor = txEnd;
    send('slides:update', { count: slideStore.count(), last: slide });
    recordEvent({ level: 'info', event: 'slide_captured', msg: 'slide ' + slideStore.count() + ' captioned' });
  } catch (e) {
    const msg = (e && e.message) || String(e);
    if ((e && e.unsupportedImage) || /429|quota|401|403|model_not_found/i.test(msg)) {
      slideDisabled = true;
      send('status', { message: 'Slide captions paused: ' + msg });
    } else {
      console.log('[slides] caption failed', msg);
    }
  } finally {
    slideBusy = false;
  }
}

function startSlideLoop() {
  stopSlideLoop();
  const cfg = getSlidesConfig();
  slideTimer = setInterval(() => { pollSlides().catch(() => {}); }, cfg.intervalMs);
  if (slideTimer.unref) slideTimer.unref();
}

function stopSlideLoop() {
  if (slideTimer) { clearInterval(slideTimer); slideTimer = null; }
}

function resetSlidesSession() {
  slideStore.clear();
  slideLastHash = null;
  slideStableCount = 0;
  slideBusy = false;
  slideDisabled = false;
  slideTxCursor = transcript.length;
}

// -------- audio routing (streaming or batch) --------
// Per-channel level report every few seconds while capturing, so "cue never
// hears me" reports can be told apart: no chunks (capture never reached the
// main process), chunks but rms≈0 (a silent/muted device), or healthy audio
// that the transcriber is dropping.
const AUDIO_LEVEL_LOG_MS = 5000;
const audioLevels = { you: { chunks: 0, peakRms: 0 }, them: { chunks: 0, peakRms: 0 }, lastLog: 0 };
function noteAudioLevel(channel, buf) {
  const lv = audioLevels[channel];
  lv.chunks++;
  if (buf.length >= 2) lv.peakRms = Math.max(lv.peakRms, rms16(buf));
  const now = Date.now();
  if (now - audioLevels.lastLog < AUDIO_LEVEL_LOG_MS) return;
  audioLevels.lastLog = now;
  const fmt = (c) => `${c}: chunks=${audioLevels[c].chunks} peakRms=${Math.round(audioLevels[c].peakRms)}`;
  console.log(`[audio] ${fmt('you')} | ${fmt('them')} (gate=${RMS_GATE}, mode=${localWhisperTranscriber ? 'local' : streamingMode ? 'streaming' : 'batch'})`);
  audioLevels.you = { chunks: 0, peakRms: 0 };
  audioLevels.them = { chunks: 0, peakRms: 0 };
}

function routeAudio(channel, pcmBuffer) {
  const buf = Buffer.from(pcmBuffer);
  noteAudioLevel(channel, buf);

  if (localWhisperTranscriber) {
    localWhisperTranscriber.push(channel, buf);
    return;
  }

  // Always run through VAD for speech state detection
  vad[channel].processChunk(buf);

  // Keep pre-speech buffer
  ringBuffers[channel].write(buf);

  if (streamingMode && streamingSTT[channel]) {
    // Streaming mode: send raw PCM directly to the WebSocket
    streamingSTT[channel].sendAudio(pcmBuffer);
  } else {
    // Batch mode: accumulate in buffers for periodic flush
    buffers[channel].push(buf);
  }
}

// -------- capture toggle --------
// Mic + system audio are both captured in the RENDERER (getUserMedia for the mic,
// getDisplayMedia loopback for system audio) so they run inside cue's own process
// and use cue's own Screen-Recording grant — no separate helper binary to authorize.
async function setCapturing(active) {
  if (active === state.capturing) return state.capturing;
  if (active && panelMode() === 'screen') { desiredCaptureState = false; return false; } // screen mode never listens

  if (active) {
    sttDisabled = false; // reset on re-enable
    startSttSession();
    const settings = store.getSettings();
    if ((settings.sttProvider || 'auto') === 'local') {
      try {
        await startLocalWhisper(settings);
        state.capturing = true;
        console.log('[cue] capture started, mode: local');
        slideDisabled = false;
        slideTxCursor = transcript.length;
        slideStore = createSlideStore({ maxSlides: getSlidesConfig().maxSlides });
        slideLastHash = null;
        slideStableCount = 0;
        startSlideLoop();
        send('capture:state', { active: true, streaming: false, mode: 'local' });
        send('slides:update', { count: 0, last: null });
        return true;
      } catch (error) {
        state.capturing = false;
        desiredCaptureState = false;
        if (error.code === 'STARTUP_CANCELLED') {
          send('stt:status', { provider: 'local', status: 'off' });
          send('capture:state', { active: false, streaming: false, mode: 'local' });
          return false;
        }
        send('stt:status', { provider: 'local', status: 'error' });
        send('status', { message: `Local transcription could not start: ${error.message} No audio was sent to a cloud provider.` });
        send('capture:state', { active: false, streaming: false, mode: 'local' });
        return false;
      }
    }

    state.capturing = true;
    // Try streaming first, fall back to batch
    const streaming = initStreamingSTT();
    if (!streaming) {
      startFlushLoop();
    }
    slideDisabled = false;
    slideTxCursor = transcript.length;
    const slideCfg = getSlidesConfig();
    slideStore = createSlideStore({ maxSlides: slideCfg.maxSlides });
    slideLastHash = null;
    slideStableCount = 0;
    startSlideLoop();
    console.log('[cue] capture started, mode:', streaming ? 'streaming' : 'batch');
    send('capture:state', { active: true, streaming: streamingMode, mode: streaming ? 'streaming' : 'batch' });
    send('slides:update', { count: 0, last: null });
    return true;
  }

  state.capturing = false;
  stopFlushLoop();
  stopStreamingSTT();
  // The last words before the stop go out as final pieces, not dropped.
  const lastWords = sendHeldAudio(takeHeldAudio()).catch(() => {});
  if (meetingMemory) {
    // Write/refresh the notes for this meeting in the background so the
    // summary survives even if cue is closed before the meeting formally ends.
    // They wait for the last words, so the notes hold them too.
    notesAfterStop(meetingMemory, lastWords);
  }
  stopSlideLoop();
  buffers.you = []; buffers.them = [];
  publikSttBatchers.you.reset(); publikSttBatchers.them.reset();
  vad.you.reset(); vad.them.reset();
  ringBuffers.you.clear(); ringBuffers.them.clear();
  const stoppingLocalTranscriber = localWhisperTranscriber;
  localWhisperTranscriber = null;
  send('capture:state', { active: false, streaming: false, mode: stoppingLocalTranscriber ? 'local' : 'off' });
  if (stoppingLocalTranscriber) {
    send('stt:status', { provider: 'local', status: 'stopping' });
    try {
      await stoppingLocalTranscriber.stop();
    } catch (error) {
      console.log('[local-whisper] stop error', error && error.message);
    } finally {
      activeWhisperModelId = null;
    }
  }
  return false;
}

// The free way to keep listening when publik transcription stops, named only when this computer has the
// local runtime (blind test r2 #20: the message named only a plan, the trial or an own key).
function localSttHint() {
  let available = false;
  try { available = !!getWhisperRuntime().available; } catch { available = false; }
  return available ? ' Or pick Local in Settings › Audio: it runs on this computer and does not use your balance.' : '';
}

// A switch between Local and the cloud route while a session runs takes effect at once, with no End and Start
// session (blind test r2 #20). Only main's side changes: the microphone and meeting audio keep running.
function sttRouteOf(settings) { return ((settings && settings.sttProvider) || 'auto') === 'local' ? 'local' : 'cloud'; }
async function switchSttRoute() {
  if (!state.capturing) return;
  const settings = store.getSettings();
  const want = sttRouteOf(settings);
  if (want === (localWhisperTranscriber ? 'local' : 'cloud')) return;
  if (want === 'local') {
    try {
      await startLocalWhisper(settings); // from here routeAudio() feeds the local transcriber
    } catch (error) {
      // The session goes on with the route it had: no "error" state, and the session button stays.
      send('status', { message: `Local transcription could not start: ${error.message} cue keeps transcribing the way it did before.` });
      return;
    }
    stopFlushLoop();
    stopStreamingSTT();
    buffers.you = []; buffers.them = [];
    publikSttBatchers.you.reset(); publikSttBatchers.them.reset();
    sttDisabled = false;
    send('capture:state', { active: true, streaming: false, mode: 'local' });
    return;
  }
  const local = localWhisperTranscriber;
  localWhisperTranscriber = null;
  if (local) {
    try { await local.stop(); } catch (error) { console.log('[local-whisper] stop error', error && error.message); }
    activeWhisperModelId = null;
  }
  sttDisabled = false;
  startSttSession();
  const streaming = initStreamingSTT();
  if (!streaming) startFlushLoop();
  send('capture:state', { active: true, streaming: streamingMode, mode: streaming ? 'streaming' : 'batch' });
}

// "Resumed your meeting from 5 min ago: 12 transcript lines and 3 answers are back." Only what came back.
function resumedMessage(ageMin, turnCount, answerCount) {
  const lines = `${turnCount} transcript line${turnCount === 1 ? '' : 's'}`;
  const answers = answerCount ? ` and ${answerCount} answer${answerCount === 1 ? '' : 's'}` : '';
  const verb = turnCount === 1 && !answerCount ? 'is' : 'are';
  return `Resumed your meeting from ${ageMin} min ago: ${lines}${answers} ${verb} back.`;
}

// -------- feature runner --------
// Screen mode: the question that "Hint", "Why not the others" and "Similar question" under its answer are about:
// { picture, question, answer, last: { mode, text } }. In memory only, and only the newest one.
let screenTurn = null;
// followUp: one of the three buttons under an answer. It asks about the same picture, no new one.
async function runFeature(mode, userText, { followUp = false } = {}) {
  if (state.busy) return;
  const screenMode = store.getSettings().panelMode === 'screen';
  const def = screenMode ? SCREEN_MODES[mode] : MODES[mode];
  if (!def) return;
  const turn = screenMode && followUp ? screenTurn : null;
  state.busy = true;
  let streamSettled = false; // drop stray tokens from a stream we've already abandoned
  try {
    const settings = store.getSettings();
    const llm = createLLM(settings);
    const userBubble = def.userBubble !== null
      ? def.userBubble
      : (mode === 'ask' ? userText : mode === 'answerThis' ? `"${(userText || '').slice(0, 60)}${userText && userText.length > 60 ? '…' : ''}"` : null);
    const category = mode !== 'leetcode' && !screenMode ? detectCategory(transcript) : null;
    send('llm:start', { userBubble, small: !!def.small, category });

    if (!llm.ready) {
      const message = llm.configurationError || ('Complete the ' + settings.provider + ' provider settings. Model: ' + (llm.model || 'unset') + '.');
      if (settings.provider === publik.PUBLIK_PROVIDER) {
        // No key yet: either the disclosure was never accepted (open it — the
        // mint happens only on "Sign in with publik"), or the install was
        // revoked or the last mint failed (offer Reconnect, and say why in
        // plain words). The message and its one button always agree. The app
        // never silently spends.
        send('llm:error', publik.notReadyMessage(publikState()));
        return;
      }
      // An own provider with no key, in a build that has publik: publik
      // first, the provider's proper name, one button that switches.
      send('llm:error', publikBuild.available
        ? { message: publik.ownProviderNotReadyMessage({ providerName: llm.providerName, missingKey: llm.missingKey, configurationError: message }), action: { kind: 'switch' } }
        : { message });
      return;
    }
    // Never a silent starter (CONTRACT §12.4): the first-run card — balance,
    // justification, "Link this computer & pick a plan" / "Later" — is shown
    // at least once before any starter usage is spent. Normally it appears
    // right after provisioning; this gate catches a card that was never
    // acknowledged (e.g. an install provisioned by an earlier release).
    if (settings.provider === publik.PUBLIK_PROVIDER && settings.apiKeys.publik && !settings.publik.cardShown) {
      send('llm:error', { message: 'publik API is set up. Take a look at the card, then ask again.', action: { kind: 'card' } });
      return;
    }

    let imageDataUrl = turn ? turn.picture : null;
    // Screen mode with no typed question: the question is in the picture, so there is no answer without it.
    const onlyPicture = screenMode && !(turn ? turn.question : userText);
    if (def.needsScreen && !turn) {
      try {
        imageDataUrl = await captureScreenshot();
        if (!imageDataUrl) throw new Error('No screen source was available.');
      }
      catch (e) {
        recordEvent({ level: 'error', event: 'screen_capture_failed', msg: e && e.message ? e.message : String(e), frame: 'captureScreenshot', context: { mode } });
        const message = process.platform === 'darwin'
          ? 'Screen capture needs permission — grant Screen Recording to cue in System Settings.'
          : process.platform === 'win32'
            ? 'Screen capture failed. Make sure cue is not blocked by Windows privacy or security software, then try again.'
            : 'Screen capture failed. Check your desktop capture permissions, then try again.';
        if (onlyPicture) { send('llm:error', { message }); return; }
        send('status', { message });
      }
    }

    // Follow-up / Recap have nothing to work with before anything was heard —
    // sent to the model anyway, it fabricates plausible generic output that
    // looks like a canned preset. Say so instead, and log how much context
    // every feature actually ran with.
    console.log(`[llm] mode=${mode} transcriptTurns=${transcript.length} capturing=${state.capturing}`);
    if (def.transcriptRequired && transcript.length === 0) {
      // Name the real button and the real cause (blind test r2b #31: the text named a "listen" button that
      // does not exist, while the session ran and transcription had stopped for an empty balance).
      send('llm:error', { message: state.capturing
        ? (sttDisabled
          ? 'Nothing was transcribed: transcription stopped. The note at the top of cue says why.'
          : 'Nothing has been transcribed yet — say something (or let the other side talk) and try again.')
        : 'Nothing captured yet. Click Start session in the top bar so cue can hear the conversation, then try again.' });
      return;
    }

    const settingsForPrompt = store.getSettings();
    let contextBlock = buildInterviewContext(settingsForPrompt, mode, screenMode ? [] : transcript);
    // Summaries of the last few meetings, so "what did we agree last time?"
    // has something to draw on. Never the current meeting, never leetcode.
    const memoryBlock = mode !== 'leetcode' && !screenMode && meetingMemory ? meetingMemory.memoryBlock() : null;
    if (memoryBlock) contextBlock = contextBlock ? contextBlock + '\n\n' + memoryBlock : memoryBlock;
    const system = def.buildSystem ? def.buildSystem(contextBlock, settingsForPrompt.aiRules || '') : (def.system || '');
    const built = def.build({ transcript, userText: userText || '', turn, last: screenMode && screenTurn ? screenTurn.last : null });

    // Watchdog: a provider that stalls mid-stream would otherwise hang the await forever,
    // leaving state.busy = true and wedging every later question until an app restart.
    // When it gives up, the HTTP request is cancelled too (guard.signal), so the
    // provider stops generating and billing an answer cue no longer shows.
    const guard = giveUpTimer(STREAM_INACTIVITY_MS, 'the model stopped responding (timed out). Please try again.');
    const rearm = guard.rearm;
    // A reasoning model streams its thinking before any text: that is
    // activity too, so a long think is not called a stalled stream. While it
    // only thinks, the renderer shows "Thinking…" (never the reasoning text).
    // The signal repeats at most every 5 s, which keeps the renderer's busy
    // failsafe from firing during a long think.
    let answerStarted = false;
    let answerText = '';
    let thinkingSentAt = 0;
    const noteActivity = (kind) => {
      if (streamSettled) return;
      rearm();
      // 'again': a cut answer is on the screen while cue asks for the whole one.
      if ((kind === 'again' || (kind === 'thinking' && !answerStarted)) && Date.now() - thinkingSentAt >= THINKING_PING_MS) {
        thinkingSentAt = Date.now();
        send('llm:thinking', {});
      }
    };
    try {
      await Promise.race([
        llm.stream({
          system,
          turns: [{ role: 'user', text: built }],
          imageDataUrl,
          onToken: (t) => { if (streamSettled) return; answerStarted = true; answerText += t; rearm(); send('llm:token', { text: t }); },
          onActivity: noteActivity,
          onAskAgain: ({ message }) => { if (streamSettled) return; send('status', { message }); recordEvent({ level: 'info', event: 'llm_asked_again', msg: message, frame: 'runFeature', context: { mode, provider: settings.provider } }); },
          onRestart: () => { if (streamSettled) return; answerText = ''; send('llm:restart', {}); },
          // "Solve what's on screen" is nothing without the picture, and so is
          // Assist before anything was heard: an answer would be invented.
          needsPicture: onlyPicture || mode === 'leetcode' || (mode === 'assist' && transcript.length === 0),
          onPictureDropped: ({ message }) => send('status', { message }),
          signal: guard.signal,
          onResponse: settings.provider === publik.PUBLIK_PROVIDER ? (res) => publikNoteHeaders(res && res.headers) : undefined,
          // A publik-balanced answer that the safety filter stopped before any
          // text showed is asked once more on another publik tier (src/llm.js).
          onRetry: (r) => recordEvent({ level: 'info', event: 'llm_filter_retry', msg: `${r.from} -> ${r.to}`, frame: 'runFeature', context: { mode, from: r.from, to: r.to, finishReason: r.finishReason } })
        }),
        guard.expired
      ]);
    } finally {
      streamSettled = true;
      guard.clear();
    }
    const followUps = screenMode && panelMode() === 'screen';
    if (followUps) {
      const asked = turn || { picture: imageDataUrl, question: userText || '', answer: '' };
      screenTurn = def.followUp ? { ...asked, last: { mode, text: answerText } } : { ...asked, answer: answerText, last: null };
    }
    send('llm:done', { followUps });
    // Kept with the open meeting, so a reopen shows it again (blind test r2 #10).
    if (meetingMemory && !screenMode) meetingMemory.onAnswer({ ts: Date.now(), mode, userBubble, category, small: !!def.small, text: answerText });
    // The own key answered: it is not bad (any more).
    clearOwnKeyFailed(settings.provider);
    // Streams settle after their headers, so the charge is reconciled from
    // GET /wallet shortly after the answer — one request per answer, debounced.
    if (settings.provider === publik.PUBLIK_PROVIDER) publikScheduleWalletRefresh();
  } catch (e) {
    recordEvent({ level: 'error', event: e && e.emptyAnswer ? 'llm_empty_answer' : 'llm_failed', code: (e && e.kind) || null, msg: e && e.message ? e.message : String(e), frame: 'runFeature', context: { mode, provider: store.getSettings().provider, finishReason: (e && e.finishReason) || null, stopKind: (e && e.stopKind) || null, retryFailed: (e && e.retryFailed) || null } });
    // A bad own key: plain words, "Switch to publik" first, "Fix my key"
    // second; never the provider's raw 401.
    if (e && e.ownKeyFailed) {
      markOwnKeyFailed(e.ownKeyFailed.provider);
      send('llm:error', publik.ownKeyFailedMessage({ providerName: e.ownKeyFailed.providerName, publikAvailable: publikBuild.available }));
      return;
    }
    const action = e && e.action ? e.action : null;
    const message = e && e.message ? e.message : String(e);
    send('llm:error', { message, action });
    // The plan page's own line replaces this hint while the page is open; when it closes, the hint and
    // its link come back (owner D3; the 0.2.23 draft check on Windows found the link gone after a close).
    if (action) publikHandleErrorAction(action, { restoreStatus: { message, action } });
  } finally {
    streamSettled = true;
    state.busy = false;
  }
}

// -------- IPC --------
// Redact on the way out, strip on the way in: the publik key never enters the
// renderer, and the renderer's whole-object Save can never clobber it.
ipcMain.handle('settings:get', () => store.redactForRenderer(store.getSettings()));
ipcMain.handle('settings:set', (_e, patch) => {
  // A Settings save lets transcription try again; the header says it runs again.
  if (sttDisabled && state.capturing) send('stt:status', { provider: 'cloud', status: 'resumed' });
  sttDisabled = false;
  const before = store.getSettings();
  const beforeProvider = before.provider;
  const beforeKey = (before.apiKeys || {})[beforeProvider];
  const next = store.setSettings(store.stripRendererPatch(patch));
  // After "Fix my key" (or another provider): a refused key that is no
  // longer selected stops counting, and a new own key gets the same free
  // check as at startup.
  const nextKey = (next.apiKeys || {})[next.provider];
  if (next.provider !== beforeProvider || nextKey !== beforeKey) {
    if (ownKeyFailure && !ownKeyFailedFor(next)) { ownKeyFailure = null; publikPush(); }
    checkSelectedOwnKey();
  }
  // Restart slide polling with the new interval when capturing (keeps slides).
  if (state.capturing) startSlideLoop();
  // Local <-> cloud transcription: at once, in line with Start/End session.
  if (state.capturing && sttRouteOf(before) !== sttRouteOf(next)) {
    captureTransition = captureTransition.catch(() => state.capturing)
      .then(() => switchSttRoute()).catch(() => {}).then(() => state.capturing);
  }
  return store.redactForRenderer(next);
});

// -------- publik API --------
// The sign-in gate (src/publik.js ensureSignedIn) runs before any window and
// mints this computer's key; publikApplyGate copies it into apiKeys.publik
// when the person chose publik. The balance line is fed by the x-publik-*
// headers on every answer and reconciled from GET /wallet.
let publikWalletTimer = null;
let publikProvisioning = null;

// -------- a bad own key (0.2.4/0.2.5 users with a home-made OpenAI key) --------
// In memory only: the provider and a short hash of the key it refused, never
// the key. It counts while the same provider and key are selected, so a new
// key or another provider clears it by itself.
let ownKeyFailure = null;
function ownKeyHash(key) { return crypto.createHash('sha256').update(String(key || '')).digest('hex').slice(0, 16); }
function ownKeyFailedFor(settings) {
  if (!ownKeyFailure || !settings || settings.provider !== ownKeyFailure.provider) return null;
  const key = (settings.apiKeys || {})[ownKeyFailure.provider];
  if (!key || ownKeyHash(key) !== ownKeyFailure.keyHash) return null;
  return { provider: ownKeyFailure.provider, providerName: normalizeProviderName(ownKeyFailure.provider) };
}
function markOwnKeyFailed(provider) {
  const key = (store.getSettings().apiKeys || {})[provider];
  if (!key || provider === publik.PUBLIK_PROVIDER) return;
  ownKeyFailure = { provider, keyHash: ownKeyHash(key) };
  publikPush();
}
function clearOwnKeyFailed(provider) {
  if (!ownKeyFailure || ownKeyFailure.provider !== provider) return;
  ownKeyFailure = null;
  publikPush();
}

// Startup, no paid call: (1) a publik key that was revoked on the dashboard
// while cue was closed shows Reconnect at once (GET /wallet marks it), not
// "Connected" until the first question fails; (2) an own provider key is
// checked with the provider's free "list models" call.
function startupChecks() {
  const s = store.getSettings();
  if (publikBuild.available && s.apiKeys.publik && !s.publik.revoked) {
    publikRefreshWallet().catch(() => {});
  }
  checkSelectedOwnKey();
}
function checkSelectedOwnKey() {
  const s = store.getSettings();
  const provider = s.provider;
  const key = (s.apiKeys || {})[provider];
  if (!provider || provider === publik.PUBLIK_PROVIDER || !key) return;
  checkOwnKey({ provider, apiKey: key }).then((verdict) => {
    recordEvent({ level: 'info', event: 'own_key_checked', msg: verdict, frame: 'checkSelectedOwnKey', context: { provider } });
    // Only if the same key is still selected when the answer comes back.
    const now = store.getSettings();
    if (verdict === 'bad' && now.provider === provider && now.apiKeys[provider] === key) markOwnKeyFailed(provider);
  }).catch(() => {});
}

// The gate's answer becomes cue's publik state. The gate shows no pay screen:
// with no stored choice it stores 'publik'. 'publik': the module's key goes
// into apiKeys.publik and publik becomes the provider a fresh settings file
// defaults to (launchApp); a 402 later offers a plan (describeGatewayError).
// A stored 'own_key' (an earlier gate, or "Disconnect publik" in Settings):
// no publik key in the settings; the settings card offers "Sign in with
// publik" (publik:accept-disclosure), which needs no new mint because the
// module keeps the credential.
function publikApplyGate(gate) {
  const c = publikModule.readCredential() || { key: gate.key, base_url: publikBuild.baseUrl, install_id: '', claim_url: null };
  if (gate.choice === 'publik') { publikConnect({ ...c, key: gate.key }, gate.wallet); return; }
  const w = gate.wallet ? publik.normalizeWallet(gate.wallet) : null;
  store.setPublik({
    apiKey: '', keyId: '', installId: c.install_id || '', baseUrl: c.base_url || publikBuild.baseUrl, claimUrl: c.claim_url || '',
    claimState: (w && w.claimState) || 'claimed', choice: 'own_key', wallet: w, balanceMicros: w ? w.balanceMicros : null, balanceAt: Date.now(),
    disclosureAccepted: 0, revoked: false, disconnected: false, lastError: '', lastErrorKind: '', lastErrorRetryAt: 0
  });
}

// The module's credential becomes cue's publik key: Settings, llm.js and
// stt.js read apiKeys.publik like every other provider key.
function publikConnect(c, wallet) {
  publikModule.setChoice('publik');
  const w = wallet ? publik.normalizeWallet(wallet) : null;
  const s = store.getSettings();
  store.setPublik({
    apiKey: c.key, installId: c.install_id || s.publik.installId || '', keyId: String(c.key).split('_')[2] || '',
    baseUrl: c.base_url || publikBuild.baseUrl, claimUrl: (w && w.claimUrl) || c.claim_url || '',
    claimState: (w && w.claimState) || s.publik.claimState || 'anonymous', choice: 'publik',
    wallet: w, balanceMicros: w ? w.balanceMicros : s.publik.balanceMicros, balanceAt: Date.now(),
    // Signed in at the gate (or chose publik in the app): no first-run card.
    disclosureAccepted: publikBuild.disclosureVersion, cardShown: true,
    revoked: false, disconnected: false, lastError: '', lastErrorKind: '', lastErrorRetryAt: 0
  });
}

function publikState() {
  const s = store.getSettings();
  const p = s.publik || {};
  const connected = !!s.apiKeys.publik;
  const wallet = p.wallet || null;
  const claimState = (wallet && wallet.claimState) || p.claimState || 'anonymous';
  const view = {
    available: publikBuild.available,
    selected: s.provider === publik.PUBLIK_PROVIDER,
    connected,
    revoked: !!p.revoked,
    disconnected: !!p.disconnected,
    keyId: p.keyId || '',
    claimState,
    claimUrl: p.claimUrl || (wallet && wallet.claimUrl) || '',
    addCreditUrl: (wallet && wallet.addCreditUrl) || '',
    topUpUrl: (wallet && wallet.topUpUrl) || p.claimUrl || '',
    starterMicros: p.starterMicros || 0,
    balanceMicros: p.balanceMicros,
    balanceAt: p.balanceAt || 0,
    wallet,
    disclosureAccepted: p.disclosureAccepted || 0,
    disclosureVersion: publikBuild.disclosureVersion,
    // The answer to the gate's plan screen: 'publik' | 'own_key' | ''.
    choice: p.choice || '',
    lastError: p.lastError || '',
    // The failure in plain words (never "fetch failed"); the raw text stays in lastError.
    problem: publik.plainProblem(p),
    // True when the last mint failed (offline, rate limited, server error),
    // as opposed to a gateway sentence such as a revoke. A failed Reconnect
    // also sets `revoked`, and the failure is still the thing to say.
    setupFailed: !!(p.lastError && p.lastErrorKind),
    // An own provider refused its key (on a question or at startup):
    // { provider, providerName } or null. Drives "Switch to publik" first.
    ownKeyFailed: ownKeyFailedFor(s),
    cardShown: !!p.cardShown,
    copy: publik.COPY,
    links: publik.LINKS
  };
  view.line = publik.balanceLine(view);
  view.footLabel = publik.footLabel(view);
  // The status sentence on the settings card (the gateway's last answer wins
  // over the fixed revoked/disconnected copy), computed here so the renderer
  // only paints.
  view.status = publik.statusLine(view);
  // CONTRACT §12: the first-run card (shown while connected && !cardShown),
  // the settings button, and the low-starter banner — all computed here so
  // the renderer only paints.
  view.card = publik.ctaView(view);
  view.settingsCta = publik.settingsCta(view);
  view.lowStarter = publik.lowStarterNotice(view);
  return view;
}
function publikPush() { send('publik:state', publikState()); }

// A new key from publik (Reconnect, a silent re-mint): the module's
// provision() keeps this computer's install_id, and the new key is read back
// with GET /wallet before it is stored. A key the gateway still refuses (401)
// drops the credential file and mints once more.
async function publikProvision() {
  if (publikProvisioning) return publikProvisioning;
  publikProvisioning = (async () => {
    try {
      let c = await publikModule.provision();
      let r = await publikModule.readWallet(c.key);
      if (r.status === 401) {
        fs.rmSync(publikModule.credentialPath(), { force: true });
        c = await publikModule.provision();
        r = await publikModule.readWallet(c.key);
      }
      if (r.status === 401) throw Object.assign(new Error(r.message || 'publik did not accept the new key.'), { status: 401 });
      publikConnect(c, r.wallet);
      recordEvent({ level: 'info', event: 'publik_provisioned', msg: String(c.key).split('_')[2] || '', frame: 'publikProvision', context: {} });
    } catch (e) {
      // Offline or a status: the plain-words kinds. A sentence from the module
      // (no token, a gateway refusal) is shown as it is.
      const offline = e instanceof TypeError || /abort|timeout/i.test(String(e && e.name));
      const fields = offline || (e && e.status) ? publik.failureFields(e) : { lastErrorKind: 'gateway', lastErrorStatus: 0, lastErrorRetryAt: 0 };
      store.setPublik({ lastError: e.message, ...fields });
      recordEvent({ level: 'error', event: 'publik_provision_failed', msg: e.message, frame: 'publikProvision', context: { status: (e && e.status) || null } });
    }
    publikPush();
    return publikState();
  })().finally(() => { publikProvisioning = null; });
  return publikProvisioning;
}

// One press reconnects: a wallet read that finds the key revoked goes on to
// mint in the same press. Before consent nothing happens: only "Sign in with
// publik" (publik:accept-disclosure) connects.
async function publikReconnect() {
  const s = store.getSettings();
  if (!s.publik.disclosureAccepted) return publikState();
  if (s.apiKeys.publik && !s.publik.revoked) {
    const after = await publikRefreshWallet();
    if (!after || !after.revoked) return after;
  }
  store.setPublik({ revoked: true });
  return publikProvision();
}

// x-publik-* headers from a streamed answer: the balance after admission
// (the hold is included), the claim state, the week. Settlement follows.
function publikNoteHeaders(headers) {
  const h = publik.readGatewayHeaders(headers);
  if (!h) return;
  const s = store.getSettings();
  const wallet = { ...(s.publik.wallet || {}) };
  if (h.balanceMicros !== null) wallet.balanceMicros = h.balanceMicros;
  if (h.claimState) wallet.claimState = h.claimState;
  if (h.weekUsedMicros !== null) wallet.weekUsedMicros = h.weekUsedMicros;
  if (h.weekBudgetMicros !== null || h.weekResetsAt) wallet.weekBudgetMicros = h.weekBudgetMicros;
  if (h.weekResetsAt) wallet.weekResetsAt = h.weekResetsAt;
  if (h.starterRemainingMicros !== null) wallet.starterRemainingMicros = h.starterRemainingMicros;
  store.setPublik({
    balanceMicros: h.balanceMicros !== null ? h.balanceMicros : s.publik.balanceMicros,
    balanceAt: Date.now(),
    claimState: h.claimState || s.publik.claimState,
    wallet,
    revoked: false
  });
  publikPush();
}

async function publikRefreshWallet() {
  const s = store.getSettings();
  if (!s.apiKeys.publik) return publikState();
  try {
    // src/publik.js readWallet: { status, wallet, message }; a 401 is a null wallet.
    const r = await publikModule.readWallet(s.apiKeys.publik);
    if (r.status === 401) {
      publikHandleRevoked({ type: 'key_revoked', reprovision: false, status: 401 });
    } else if (!r.wallet) {
      recordEvent({ level: 'warn', event: 'publik_wallet_failed', msg: r.message || `GET /wallet answered ${r.status}`, frame: 'publikRefreshWallet', context: { status: r.status } });
    } else {
      const w = publik.normalizeWallet(r.wallet);
      store.setPublik({
        wallet: w, balanceMicros: w.balanceMicros, balanceAt: Date.now(), claimState: w.claimState,
        claimUrl: w.claimUrl || (w.claimState === 'claimed' ? '' : s.publik.claimUrl), revoked: false, disconnected: false, lastError: ''
      });
    }
  } catch (e) {
    recordEvent({ level: 'warn', event: 'publik_wallet_failed', msg: e.message, frame: 'publikRefreshWallet', context: { status: null } });
  }
  publikPush();
  return publikState();
}
function publikScheduleWalletRefresh() {
  clearTimeout(publikWalletTimer);
  publikWalletTimer = setTimeout(() => { publikRefreshWallet().catch(() => {}); }, 1500);
}

// 401 key_revoked: reprovision:true (idle sweep) → re-mint on our own with the
// same install_id; reprovision:false (removed from the dashboard) → stay
// disconnected until the user presses Reconnect.
function publikHandleRevoked(e) {
  const revokedType = !!(e && e.type === 'key_revoked');
  const silent = revokedType && e.reprovision === true;
  // "disconnected" is the dashboard/uninstaller removal only; a plain 401
  // (invalid_api_key) just asks for Reconnect.
  store.setPublik({ revoked: true, disconnected: revokedType && !silent, lastError: '' });
  if (silent) publikProvision().catch(() => {});
}
function publikHandleErrorAction(action, { restoreStatus = null } = {}) {
  if (!action) return;
  if (action.kind === 'link' && action.offerPlan) { offerPlanNow({ restoreStatus }).catch(() => {}); return; }
  if (action.kind === 'reprovision') {
    publikHandleRevoked({ type: 'key_revoked', reprovision: true });
    return;
  }
  // A 401 on a question (or a transcription): the key on disk is dead. Mark
  // it now, so Settings shows Reconnect and the first Reconnect press mints.
  if (action.kind === 'reconnect' && action.revoked) {
    const s = store.getSettings();
    if (!s.apiKeys.publik || s.publik.revoked) return;
    publikHandleRevoked({ type: action.revoked === 'key_revoked' ? 'key_revoked' : 'invalid_api_key', reprovision: false });
    publikPush();
  }
}

ipcMain.handle('publik:state', () => publikState());
ipcMain.handle('publik:accept-disclosure', async () => {
  // "Sign in with publik" / "Switch to publik" in the app: consent to run on
  // publik. It also selects publik if the user had moved away. The module's
  // credential already holds this computer's key (the gate minted it at
  // start-up), so no new mint is needed unless that key is gone.
  if (!publikBuild.available) return publikState();
  store.setPublik({ disclosureAccepted: publikBuild.disclosureVersion });
  store.setSettings({ provider: publik.PUBLIK_PROVIDER });
  const c = process.env.PUBLIK_API_KEY
    ? { key: process.env.PUBLIK_API_KEY, base_url: process.env.PUBLIK_API_BASE_URL || publikBuild.baseUrl, install_id: '', claim_url: null }
    : publikModule.readCredential();
  if (c && !store.getSettings().publik.revoked) {
    let wallet = null;
    try {
      const r = await publikModule.readWallet(c.key);
      if (r.status === 401) return publikProvision();
      wallet = r.wallet;
    } catch (e) { /* publik not reachable: the stored key still stands; the balance line fills in later */ }
    publikConnect(c, wallet);
    publikPush();
    return publikState();
  }
  return publikProvision();
});
ipcMain.handle('publik:reconnect', () => publikReconnect());
ipcMain.handle('publik:refresh', () => publikRefreshWallet());
ipcMain.handle('publik:disconnect', async () => {
  // "Use my own key": cue stops using this computer's publik key. The module
  // keeps the credential with choice own_key, so the gate does not ask again
  // at the next start and a later "Sign in with publik" needs no new mint.
  publikModule.setChoice('own_key');
  store.setPublik({ apiKey: '', keyId: '', choice: 'own_key', disclosureAccepted: 0, revoked: false, disconnected: false, balanceMicros: null, wallet: null, lastError: '' });
  publikPush();
  return publikState();
});
// "Later" or the primary button on the first-run card: the card was shown for
// this starter grant. Touches publik.cardShown only — the key stays in place
// and the balance is kept (§12.1).
ipcMain.handle('publik:card-seen', () => {
  try { publik.markCardSeen(store); } catch (e) { recordEvent({ level: 'error', event: 'publik_card_seen_failed', msg: e.message, frame: 'publik:card-seen', context: {} }); }
  publikPush();
  return publikState();
});
// The only path a gateway-supplied URL can take out of the app: publikhq.com
// only. A link off that origin is dropped (the stored claim link stands in
// when it is safe); nothing else is ever handed to the system browser.
ipcMain.on('publik:open', (_e, url) => { openPublikLink(url); });
// Sign-in and "Get a plan" stay inside cue: publik's embedded page in a window of cue's own. Only a
// link with no embedded page (the dashboard, a help page) goes to the browser. Resolves when the
// embedded page closes (at once for the browser).
function openPublikLink(url) {
  // "Pricing page" (owner D7): publik's public Pricing page, in the browser. publik's SDK would turn /pricing
  // into the embedded plan page ("Get a plan for cue"), which is not what the button says (0.2.23 draft check).
  if (url === publik.LINKS.pricingPage) return shell.openExternal(url).catch(() => {});
  const s = store.getSettings();
  const target = publik.resolveOpenTarget(url, s.publik.claimUrl);
  if (!target) { recordEvent({ level: 'warn', event: 'publik_open_dropped', msg: '', frame: 'publik:open', context: {} }); return Promise.resolve(); }
  return publikModule.insideUrlFor(s.apiKeys.publik, target).then((inside) => {
    if (!inside) return shell.openExternal(target).catch(() => {});
    const { result } = openSignInView(inside, { parent: win && !win.isDestroyed() ? win : null, modal: false, hidden: captureProtectionOn() });
    return result.then(() => publikRefreshWallet()).catch(() => {});
  }).catch(() => { shell.openExternal(target).catch(() => {}); });
}

// Owner D3 (Dec 12 2026): "auto should fall back to purchase a plan if no balance". When publik answers
// 402 (no balance) for an answer or a transcription, cue does NOT switch to Local by itself: it opens
// publik's embedded plan page at once, with a line that names the 7-day free trial and no amount. A
// person who closes it sees the hint of before (the 402 sentence with its link; for transcription also
// "Or pick Local in Settings > Audio"). At most one offer per PLAN_OFFER_QUIET_MS, never two at once, and
// only an embedded page: no browser opens by itself.
const PLAN_OFFER_QUIET_MS = 10 * 60 * 1000;
const PUBLIK_PAGE_ORIGIN = process.env.PUBLIK_ORIGIN || 'https://publikhq.com'; // same origin as src/publik.js
let planOfferOpen = false;
let planOfferAt = 0;
function shouldOfferPlan(now, { open, lastAt }) {
  return !open && (!lastAt || now - lastAt >= PLAN_OFFER_QUIET_MS);
}
// Where the plan page goes: clear of cue's status line (#cue-status), read from the page in screen coordinates.
// null (no line, no room): the page is centred as before.
async function planViewBounds() {
  if (!win || win.isDestroyed()) return null;
  try {
    const rect = await win.webContents.executeJavaScript(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => {
      const el = document.getElementById('cue-status');
      if (!el || !el.classList.contains('show')) return done(null);
      const r = el.getBoundingClientRect();
      done({ x: r.left, y: r.top, width: r.width, height: r.height });
    })))`, true);
    if (!rect || !rect.width) return null;
    const content = win.getContentBounds();
    const line = { x: content.x + rect.x, y: content.y + rect.y, width: rect.width, height: rect.height };
    return placeClearOf({ width: 480, height: 720 }, screen.getDisplayMatching({ x: Math.round(line.x), y: Math.round(line.y), width: Math.round(line.width), height: Math.round(line.height) }).workArea, line);
  } catch {
    return null;
  }
}
async function offerPlanNow({ restoreStatus = null } = {}) {
  if (!shouldOfferPlan(Date.now(), { open: planOfferOpen, lastAt: planOfferAt })) return false;
  planOfferOpen = true;
  planOfferAt = Date.now();
  try {
    const key = store.getSettings().apiKeys.publik;
    const inside = key ? await publikModule.insideUrlFor(key, `${PUBLIK_PAGE_ORIGIN}/wallet/add`).catch(() => null) : null;
    if (!inside) { recordEvent({ level: 'warn', event: 'plan_offer_skipped', msg: 'no embedded plan page', frame: 'offerPlanNow', context: {} }); return false; }
    recordEvent({ level: 'info', event: 'plan_offer_opened', msg: '', frame: 'offerPlanNow', context: {} });
    // The line stays while the page is open, and the page opens where it leaves the line in view.
    send('status', { message: publik.planOfferText(store.getSettings().publik), persist: true });
    const bounds = await planViewBounds();
    const { result } = openSignInView(inside, { parent: win && !win.isDestroyed() ? win : null, modal: false, bounds, hidden: captureProtectionOn() });
    await result.catch(() => {});
    publikRefreshWallet().catch(() => {});
    if (restoreStatus) send('status', restoreStatus);
    return true;
  } finally {
    planOfferOpen = false;
  }
}
// A session that runs, or that starts now.
function isListening() { return state.capturing || desiredCaptureState; }
ipcMain.handle('capture:toggle', () => switchCapturing(!desiredCaptureState));
function switchCapturing(targetState) {
  desiredCaptureState = targetState;
  if (!targetState && !state.capturing && localWhisperTranscriber) {
    localWhisperTranscriber.forceStop().catch(() => {});
  }
  captureTransition = captureTransition
    .catch(() => state.capturing)
    .then(() => setCapturing(targetState));
  return captureTransition;
}
ipcMain.handle('capture:state', () => ({ active: state.capturing }));
ipcMain.handle('whisper:models', () => getWhisperOverview());
ipcMain.handle('whisper:model-download', async (_event, modelId) => {
  if (!whisperModelManager) throw new Error('The local Whisper model manager is not ready.');
  const result = await whisperModelManager.download(modelId, (progress) => send('whisper:download-progress', progress));
  send('whisper:models-changed', { modelId });
  return result;
});
ipcMain.handle('whisper:model-cancel', (_event, modelId) => {
  if (!whisperModelManager) return false;
  return whisperModelManager.cancelDownload(modelId);
});
ipcMain.handle('whisper:model-delete', async (_event, modelId) => {
  requireWhisperModel(modelId);
  if (activeWhisperModelId === modelId) {
    throw new Error('Stop listening before deleting the active model.');
  }
  const result = await whisperModelManager.deleteModel(modelId);
  send('whisper:models-changed', { modelId });
  return result;
});
ipcMain.handle('whisper:model-import', async (_event, modelId) => {
  if (!whisperModelManager) throw new Error('The local Whisper model manager is not ready.');
  requireWhisperModel(modelId);
  if (activeWhisperModelId === modelId) {
    throw new Error('Stop listening before replacing the active model.');
  }
  const selection = await panelKeyboard.duringDialog(() => dialog.showOpenDialog(win, {
    title: `Import ggml-${modelId}.bin`,
    properties: ['openFile'],
    filters: [{ name: 'whisper.cpp model', extensions: ['bin'] }]
  }));
  if (selection.canceled || !selection.filePaths[0]) return { cancelled: true };
  const result = await whisperModelManager.importModel(modelId, selection.filePaths[0]);
  send('whisper:models-changed', { modelId });
  return result;
});
ipcMain.handle('platform:info', () => ({
  platform: process.platform,
  winBuild: WIN_BUILD,
  winSupportsContentProtection: WIN_SUPPORTS_CONTENT_PROTECTION
}));
ipcMain.handle('transcript:clear', () => {
  if (meetingMemory) meetingMemory.end().catch(() => {}); // it stays in history with its notes
  transcript.splice(0, transcript.length);
  resetSlidesSession();
  send('slides:update', { count: 0, last: null });
  return { ok: true };
});
ipcMain.handle('slides:list', () => slideStore.list());
ipcMain.handle('slides:state', () => ({
  ...getSlidesConfig(),
  count: slideStore.count(),
  polling: !!slideTimer,
  disabled: slideDisabled
}));
ipcMain.handle('slides:clear', () => {
  resetSlidesSession();
  send('slides:update', { count: 0, last: null });
  return { ok: true };
});
ipcMain.on('ask', (_e, payload) => runFeature(payload.mode, payload.text, { followUp: payload.followUp === true }));
ipcMain.on('mic:pcm', (_e, arrayBuffer) => { if (state.capturing) routeAudio('you', arrayBuffer); });
ipcMain.on('system:pcm', (_e, arrayBuffer) => { if (state.capturing) routeAudio('them', arrayBuffer); });
// Click-through. The renderer says when the pointer is over a gap (ignore) or over cue's own UI (take clicks).
// It learns where the pointer is from mousemove events, and while the window ignores the mouse those come only
// through `forward: true` (blind test r2: every click went to the window behind cue in 7 of 11 sessions).
//   macOS, Windows: main also watches the pointer while the window ignores the mouse and tells the renderer
//     where it is, so clicks come back even when the forwarded moves stop (Windows, after a relaunch).
//   Linux: X11 forwards no mouse moves to a window that ignores the mouse, and Chromium's cursor position
//     stays at the last place cue saw the pointer, so neither path works. The window never ignores the mouse
//     there; instead its shape is cue's UI only (window:shape), and the screen behind takes every other click.
let mouseIgnored = false;
let cursorWatch = null;
let lastCursorKey = '';
ipcMain.on('mouse:ignore', (_e, v) => {
  if (!win || win.isDestroyed()) return;
  if (!v) panelKeyboard.settle(); // the pointer is on the panel: a press can follow
  mouseIgnored = !!v && !isLinux;
  win.setIgnoreMouseEvents(mouseIgnored, { forward: true });
  if (mouseIgnored) startCursorWatch(); else stopCursorWatch();
});
// Copy for answers, the recap and the email (blind test r2b #25): the Copy button under each answer, and a
// right-click menu with Copy on selected text and Cut / Copy / Paste in the question box.
ipcMain.on('clipboard:write', (_e, text) => {
  if (typeof text === 'string' && text.length <= 200_000) clipboard.writeText(text);
});
function contextMenuFor(params) {
  if (params.isEditable) {
    return [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { type: 'separator' }, { role: 'selectAll' }];
  }
  if (params.selectionText && params.selectionText.trim()) return [{ role: 'copy' }];
  return [];
}
const MAX_SHAPE_RECTS = 16;
ipcMain.on('window:shape', (_e, rects) => {
  if (!isLinux || !win || win.isDestroyed() || typeof win.setShape !== 'function') return;
  const clean = (Array.isArray(rects) ? rects : []).slice(0, MAX_SHAPE_RECTS).map((r) => ({
    x: Math.max(0, Math.round(Number(r && r.x) || 0)),
    y: Math.max(0, Math.round(Number(r && r.y) || 0)),
    width: Math.max(0, Math.round(Number(r && r.width) || 0)),
    height: Math.max(0, Math.round(Number(r && r.height) || 0)),
  })).filter((r) => r.width > 0 && r.height > 0);
  // An empty list makes the whole window rectangular again: keep one pixel instead.
  win.setShape(clean.length ? clean : [{ x: 0, y: 0, width: 1, height: 1 }]);
});
function cursorPointInWindow() {
  if (!win || win.isDestroyed() || !win.isVisible()) return null;
  const p = screen.getCursorScreenPoint();
  const b = win.getBounds();
  if (p.x < b.x || p.y < b.y || p.x >= b.x + b.width || p.y >= b.y + b.height) return null;
  return { x: p.x - b.x, y: p.y - b.y };
}
function startCursorWatch() {
  if (cursorWatch) return;
  lastCursorKey = '';
  cursorWatch = setInterval(() => {
    if (!mouseIgnored || !win || win.isDestroyed()) { stopCursorWatch(); return; }
    const point = cursorPointInWindow();
    const key = point ? `${point.x},${point.y}` : '';
    if (!point || key === lastCursorKey) { lastCursorKey = key; return; }
    lastCursorKey = key;
    win.webContents.send('cursor:point', point);
  }, 40);
}
function stopCursorWatch() {
  clearInterval(cursorWatch);
  cursorWatch = null;
}
// Window dragging is done here rather than with CSS drag regions, which misbehave while the
// renderer toggles click-through. The window follows the cursor until the renderer says stop.
let windowDrag = null;
ipcMain.on('window:drag-start', () => {
  if (!win || win.isDestroyed()) return;
  stopWindowDrag();
  const cursor = screen.getCursorScreenPoint();
  const bounds = win.getBounds();
  const offsetX = cursor.x - bounds.x, offsetY = cursor.y - bounds.y;
  windowDrag = setInterval(() => {
    if (!win || win.isDestroyed()) { stopWindowDrag(); return; }
    const { x, y } = screen.getCursorScreenPoint();
    // setBounds with a fixed size: setPosition can resize the window when crossing mixed-DPI displays on Windows.
    win.setBounds({ x: x - offsetX, y: y - offsetY, width: bounds.width, height: bounds.height });
  }, 16);
});
ipcMain.on('window:drag-end', () => {
  if (!windowDrag) return;
  stopWindowDrag();
  refitPanel();
  saveWindowPosition();
});
function stopWindowDrag() {
  clearInterval(windowDrag);
  windowDrag = null;
}
// A drag at an edge or a corner of the panel. Same way as the window drag: main follows the pointer until the
// renderer says stop, because the window itself changes under it. `height` is the panel as it is drawn now.
let panelDrag = null;
ipcMain.on('panel:resize-start', (_e, edge, height) => {
  if (!win || win.isDestroyed() || !panelSize.EDGES.includes(edge) || !Number.isFinite(height)) return;
  stopPanelDrag();
  const cursor = screen.getCursorScreenPoint();
  const from = { ...columnPlace(), w: panelNow.w, h: height };
  const { workArea } = screen.getDisplayMatching(panelSize.panelRect(from, panelNow));
  let last = cursor;
  panelDrag = setInterval(() => {
    if (!win || win.isDestroyed()) { stopPanelDrag(); return; }
    const p = screen.getCursorScreenPoint();
    if (p.x === last.x && p.y === last.y) return; // a press with no move changes nothing (the double press)
    last = p;
    const to = panelSize.resize(edge, from, p.x - cursor.x, p.y - cursor.y, workArea);
    panelWish = { w: to.w === null ? panelWish.w : to.w, h: to.h === null ? panelWish.h : to.h };
    panelNow = { w: to.w === null ? panelNow.w : to.w, h: to.h === null ? panelNow.h : to.h };
    win.setBounds(panelSize.windowBounds(to, panelNow, workArea));
    sendPanelSize();
  }, 16);
});
ipcMain.on('panel:resize-end', () => {
  if (!panelDrag) return;
  stopPanelDrag();
  savePanelSize();
});
function stopPanelDrag() {
  clearInterval(panelDrag);
  panelDrag = null;
}
function savePanelSize() {
  store.setSettings(panelSize.wishSettings(panelWish, panelMode()));
  saveWindowPosition();
}
// Back to the normal size: a double press on an edge, or the button in Settings. The middle stays where it is.
ipcMain.on('panel:size-normal', () => {
  if (!win || win.isDestroyed()) return;
  stopPanelDrag();
  const at = columnPlace();
  const { workArea } = screen.getDisplayMatching(panelSize.panelRect(at, panelNow));
  const before = panelNow.w;
  panelWish = { w: null, h: null };
  panelNow = panelSize.fit(panelWish, workArea, panelMode());
  const to = panelSize.place({ x: at.x + (before - panelNow.w) / 2, y: at.y }, panelNow, workArea);
  win.setBounds(panelSize.windowBounds(to, panelNow, workArea));
  sendPanelSize();
  savePanelSize();
});
// Meeting or screen mode (report faf240dd): from the switch in the panel, Settings, the first steps or the
// permission window. Screen mode never listens, so a running session ends first, and only when the person says so.
let askingMode = false;
ipcMain.handle('mode:set', async (_e, mode) => {
  if (!panelSize.MODES.includes(mode) || mode === panelMode() || askingMode) return panelMode();
  if (mode === 'screen' && isListening()) {
    askingMode = true;
    const answer = await showUpdateMessage({
      message: 'End the session first?',
      detail: 'Screen mode does not listen. What cue heard stays in the transcription history of meeting mode.',
      buttons: ['End session', 'Keep the session'], defaultId: 0, cancelId: 1,
    });
    askingMode = false;
    if (answer.response !== 0) return panelMode();
    if (isListening()) switchCapturing(false).catch(() => {});
  }
  store.setSettings({ panelMode: mode });
  screenTurn = null; // its picture goes too
  panelWish = panelSize.readWish(store.getSettings(), mode);
  if (!win || win.isDestroyed()) return mode; // the permission window comes before the panel
  stopPanelDrag();
  const at = columnPlace();
  const { workArea } = screen.getDisplayMatching(panelSize.panelRect(at, panelNow));
  const before = panelNow.w;
  panelNow = panelSize.fit(panelWish, workArea, mode);
  // The right edge stays where it is, so the switch stays under the pointer.
  win.setBounds(panelSize.windowBounds(panelSize.place({ x: at.x + before - panelNow.w, y: at.y }, panelNow, workArea), panelNow, workArea));
  sendPanelSize();
  saveWindowPosition();
  return mode;
});
// Only the system settings panes. Windows: Settings opened behind the always-on-top overlay, so cue's guide
// covered the switch it asked for (blind test r2 #19). cue steps back (not on top) until the person clicks it.
let steppedBack = false;
ipcMain.on('open-pane', (e, url) => {
  if (typeof url !== 'string' || !/^(ms-settings:|x-apple\.systempreferences:)/.test(url)) return;
  const from = BrowserWindow.fromWebContents(e.sender);
  if (isWindows && from && from === win && !win.isDestroyed()) {
    steppedBack = true;
    win.setAlwaysOnTop(false);
  }
  shell.openExternal(url).catch(() => {});
});
// Every press on the panel. `wantsKeyboard`: into a text box, or the end of a text selection.
ipcMain.on('panel:press', (_e, wantsKeyboard) => {
  if (!win || win.isDestroyed()) return;
  if (steppedBack) { steppedBack = false; win.setAlwaysOnTop(true, 'screen-saver', 1); }
  if (wantsKeyboard) panelKeyboard.take();
});
ipcMain.on('app:quit', () => app.quit());
ipcMain.on('log', (_e, msg) => console.log('[renderer]', msg));
// -------- resume / job-description file import --------
// The dialog runs in MAIN and is filtered to pdf/docx; the renderer never supplies a path.
// The parsed text is RETURNED to the renderer, which drops it into the existing
// #resume-text / #job-description textareas so settings keep a single source of truth.
async function pickAndParseDocument() {
  const res = await panelKeyboard.duringDialog(() => dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: 'Resume / Job description', extensions: ['pdf', 'docx'] }]
  }));
  if (res.canceled || !res.filePaths.length) return null;
  const filePath = res.filePaths[0];
  const text = await parseDocumentFile(filePath);
  return { fileName: path.basename(filePath), text };
}
ipcMain.handle('profile:pickDocument', async () => {
  try {
    const picked = await pickAndParseDocument();
    if (!picked) return { canceled: true };
    return { canceled: false, fileName: picked.fileName, text: picked.text };
  } catch (e) {
    return { canceled: false, error: (e && e.message) || String(e) };
  }
});
ipcMain.on('app:quit', () => app.quit());
ipcMain.handle('applink:state', () => appLinkConsentState());
ipcMain.handle('applink:revoke', (_e, callerId) => {
  // Forgetting a caller also clears its separate slide-caption consent decision,
  // so a caller the user re-approves later is asked about slides again too,
  // rather than silently inheriting whatever it was granted or denied before.
  store.clearSlidesConsent(callerId);
  return revokeAppLinkCaller(callerId);
});

// The setup step's "Check screen access": one capture through the same path as every answer
// (src/screen.js: /usr/sbin/screencapture on macOS), so a macOS box about screen access (on macOS 15 and
// later: "bypass the system private window picker") comes during setup, not at the first answer in a call
// (blind test r2b #9). A desktopCapturer thumbnail is not used: on macOS it can be empty with access on, and
// it is not the path the answers use. The picture is dropped at once; ok: a picture came back.
ipcMain.handle('screen:check', async () => {
  try {
    return { ok: !!(await captureScreenshot()) };
  } catch (_) {
    return { ok: false };
  }
});

// -------- permissions IPC --------
// Screen mode does not use the microphone, so only the screen counts there.
function permissionsDone(status) { return status.screen === 'granted' && (status.mic === 'granted' || panelMode() === 'screen'); }
ipcMain.handle('permissions:check', async (_event, quiet) => ({ ...(await getPermissionStatus(quiet === true)), screenOnly: panelMode() === 'screen' }));
ipcMain.handle('permissions:request', () => requestPermissions());
ipcMain.on('permissions:continue', async () => {
  const status = await getPermissionStatus();
  if (permissionsDone(status)) {
    if (permWin) { permWin.close(); permWin = null; }
    launchApp();
  }
});
let restarting = false;
ipcMain.on('permissions:restart', () => {
  if (restarting) return; // a second click must not start a second cue
  restarting = true;
  // An update that is ready and waits for its question installs with this restart, and the installer starts cue again.
  const update = [...updateMessages.values()].find((m) => m.message.buttons[0] === 'Restart Now');
  if (update) { update.resolve({ response: 0 }); return; }
  app.relaunch();
  app.quit();
});

// -------- shortcuts --------
function registerShortcuts() {
  shortcutState.say = globalShortcut.register('CommandOrControl+Return', () => runFeature('say', ''));
  shortcutState.assist = globalShortcut.register('CommandOrControl+Shift+Return', () => runFeature('assist', ''));
  shortcutState.leetcode = globalShortcut.register('CommandOrControl+H', () => runFeature('leetcode', ''));
  shortcutState.hide = globalShortcut.register('CommandOrControl+Shift+/', () => send('hide:toggle', {}));
  shortcutState.quit = globalShortcut.register('CommandOrControl+Shift+X', () => app.quit());
  for (const [name, wasRegistered] of Object.entries(shortcutState)) {
    if (!wasRegistered) {
      recordEvent({ level: 'warn', event: 'shortcut_unavailable', msg: 'another application holds the ' + name + ' shortcut', frame: 'registerShortcuts', context: { shortcut: name } });
    }
  }
}

// -------- permissions --------
// systemPreferences.getMediaAccessStatus('screen') is unreliable: it can return
// 'not-determined' or 'denied' even after the user has granted Screen Recording,
// especially in dev mode (unsigned / no proper app bundle).  As a fallback we
// actually attempt a capture and inspect the thumbnail — if it contains any
// non-zero pixel data, macOS is giving us real screen content, i.e. granted.
async function verifyScreenAccess(quiet) {
  const sysStatus = systemPreferences.getMediaAccessStatus('screen');
  if (sysStatus === 'granted' || quiet) return sysStatus;

  // Fallback: try an actual capture and check the thumbnail for real pixels.
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 16, height: 16 },
    });
    if (sources.length > 0) {
      const bmp = sources[0].thumbnail.toBitmap();
      // toBitmap() returns raw RGBA bytes; any non-zero byte means real content
      if (bmp && bmp.some(byte => byte !== 0)) return 'granted';
    }
  } catch (_) {}

  return sysStatus;  // return the original system status if fallback didn't help
}

// macOS answers a running process as it did at its start: Screen Recording that is switched on while cue
// runs reaches cue only after a restart. A new process gets the present answer, and macOS counts a child
// of cue as cue, so this child says if only the restart is missing. It never makes macOS ask.
function screenAccessAfterRestart() {
  const js = "ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]); $.CGPreflightScreenCaptureAccess()";
  return new Promise((resolve) => {
    require('child_process').execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', js], { timeout: 5000 },
      (err, out) => resolve(!err && String(out).trim() === 'true'));
  });
}

// quiet: only read the answers. The capture attempt in verifyScreenAccess() can make macOS ask.
async function getPermissionStatus(quiet = false) {
  // systemPreferences.getMediaAccessStatus('microphone') is also implemented on
  // Windows (it reads the Settings > Privacy > Microphone toggle); 'screen' has
  // no per-app gate on Windows so verifyScreenAccess() falls straight through to
  // 'granted' there. Only genuinely ungated platforms (e.g. Linux) keep the old
  // hard-coded "granted" fallback.
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const status = {
      mic: systemPreferences.getMediaAccessStatus('microphone'),
      screen: await verifyScreenAccess(quiet),
    };
    if (isMac && status.screen !== 'granted') status.restart = await screenAccessAfterRestart();
    return status;
  }
  return { mic: 'granted', screen: 'granted' };
}

async function requestPermissions() {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return true;

  if (process.platform === 'darwin') {
    // Trigger the macOS microphone permission dialog (first-use only)
    const micStatus = systemPreferences.getMediaAccessStatus('microphone');
    if (micStatus !== 'granted' && panelMode() !== 'screen') {
      await systemPreferences.askForMediaAccess('microphone');
    }

    // Trigger the macOS screen-recording permission dialog (first-use only).
    // There is no askForMediaAccess('screen'), but attempting to enumerate
    // sources via desktopCapturer will cause macOS to prompt the user.
    const screenStatus = await verifyScreenAccess();
    if (screenStatus !== 'granted') {
      try { await desktopCapturer.getSources({ types: ['screen'] }); } catch (_) {}
    }
  }
  // Windows has no OS-level "ask" dialog (systemPreferences.askForMediaAccess is
  // macOS-only) — mic access is governed entirely by the Settings toggle the user
  // flips themselves, which getPermissionStatus() below reads directly.

  return permissionsDone(await getPermissionStatus());
}

function createPermissionsWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  const W = 500, H = 580;
  permWin = new BrowserWindow({
    width: W,
    height: H,
    x: Math.round(workArea.x + (workArea.width - W) / 2),
    y: Math.round(workArea.y + (workArea.height - H) / 2),
    frame: false,
    transparent: true,
    hasShadow: true,
    resizable: false,
    skipTaskbar: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    }
  });
  permWin.loadFile(path.join(__dirname, 'renderer', 'permissions.html'));
  permWin.webContents.on('did-finish-load', () => permWin.show());
}

// -------- launch (called after permissions are confirmed) --------
function launchApp() {
  if (appLaunched) {
    // Already launched once (Windows startup runs launchApp() unconditionally
    // even while the permission gate is still showing). Just dismiss the gate
    // and bring the existing main window forward instead of building a second
    // one on top of it.
    if (permWin && !permWin.isDestroyed()) { permWin.close(); permWin = null; }
    if (win && !win.isDestroyed()) { win.showInactive(); }
    return;
  }
  appLaunched = true;

  if (isMac && app.dock) app.dock.hide();
  // macOS: a second start makes the cue that runs the active app. Its panel is on the screen already.
  app.on('activate', panelKeyboard.startedAgain);

  // Before the app-link snapshot and before the window exists, so a first run
  // with the choice 'publik' from the gate boots with provider 'publik'.
  // Runs once per settings file and never moves a user who has a working key.
  // No network call happens here.
  if (store.getSettings().publik.choice === 'publik' && store.applyPublikDefault(publikBuild)) {
    recordEvent({ level: 'info', event: 'publik_default_applied', msg: '', frame: 'launchApp', context: {} });
  }

  whisperModelManager = new WhisperModelManager({ userDataPath: app.getPath('userData') });

  meetingMemory = createMeetingMemory({
    store: createMeetingStore({ file: path.join(app.getPath('userData'), 'meetings.json'), debounceMs: 1500 }),
    llmFactory: () => createLLM(store.getSettings()),
    log: (msg) => console.log('[meetings]', msg),
    onRetry: (r) => recordEvent({ level: 'info', event: 'llm_filter_retry', msg: `${r.from} -> ${r.to}`, frame: 'meetingNotes', context: { mode: 'notes', from: r.from, to: r.to, finishReason: r.finishReason } })
  });
  restoredTurns = meetingMemory.resumeOpen();
  if (restoredTurns.length) transcript.push(...restoredTurns.slice(-MAX_TRANSCRIPT_TURNS));
  meetingMemory.catchUp().then((n) => { if (n) console.log(`[meetings] wrote notes for ${n} earlier meeting(s)`); }).catch(() => {});

  const allowMedia = (permission) => permission === 'media' || permission === 'microphone' || permission === 'audioCapture' || permission === 'display-capture' || permission === 'screen';
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(allowMedia(permission)));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowMedia(permission));

  // System-audio loopback for getDisplayMedia: hand back a screen source with 'loopback'
  // audio so the renderer can capture what's playing (Zoom/Meet) using cue's own grant.
  //
  // Two things are true here and both must hold.
  //
  // 1. `audio` must be the string 'loopback' or 'loopbackWithMute' (or a WebFrameMain).
  // Electron's native binding for this callback rejects anything else, including a
  // plain boolean. Windows used to get `true`, which threw synchronously and surfaced
  // to the renderer as AbortError "Error starting capture" ("Meeting audio could not be
  // started"), and also invoked this one-time `callback` a SECOND time. Never pass a
  // boolean on any platform, and invoke `callback` from exactly one place.
  //
  // 2. On macOS the grant is not free: the only route to system audio is a
  // ScreenCaptureKit session over a real display, so while it is held open macOS paints
  // its screen-recording indicator and names cue under Control Center's "Currently
  // Sharing" — pixels every screen-share viewer sees. Nothing app-side suppresses it
  // (an audio-only grant is rejected by Chromium; a window source lights the same
  // indicator), so the honest answer is consent: never open that session on macOS
  // unless the user switched Meeting audio on in Settings > Audio. This guard is the
  // enforcement point and holds even if another renderer path calls getDisplayMedia.
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    // The macOS consent gate resolves to an empty source list instead of invoking the
    // one-time reply itself, so this handler keeps exactly one invocation site.
    // test/display-media-audio.test.js counts them, because a second site is how the
    // "One-time callback was called more than once" bug happened before.
    const allowed = !isMac || Boolean(store.getSettings().meetingAudio);
    (allowed ? desktopCapturer.getSources({ types: ['screen'] }) : Promise.resolve([]))
      .then((sources) => (sources.length ? { video: sources[0], audio: 'loopback' } : undefined))
      .catch((err) => {
        console.error('[main] system audio: desktopCapturer.getSources failed:', err);
        return undefined;
      })
      .then((request) => callback(request));
  }, { useSystemPicker: false });

  // Started before the shortcuts so their registration failures are recorded.
  startAppLink({
    snapshot: () => ({
      state,
      transcript,
      settings: store.getSettings(),
      sttDisabled,
      shortcuts: { ...shortcutState },
      windowAlive: !!(win && !win.isDestroyed()),
      slides: slideStore.list(),
    }),
    setCapturing: switchCapturing, // as the button in the bar does: isListening() knows it while the session starts
    screenMode: () => panelMode() === 'screen',
    getSlides: () => slideStore.list(),
    getSlidesConsent: (callerId) => store.getSlidesConsent(callerId),
    setSlidesConsent: (callerId, decision) => store.setSlidesConsent(callerId, decision),
    // Looked up rather than captured: the window is recreated on 'activate',
    // so a reference taken at startup goes stale.
    getWindow: () => win,
    takeKeyboard: () => panelKeyboard.take(),
  });

  createWindow();
  registerShortcuts();
  startupChecks();
  createTrayOnce();
  watchScreens();
  // cue was started with "Report a Bug" from its icon. An open permission window has the page itself.
  if (!permWin) report.openWaiting();
}

// -------- menu bar / tray icon (owner D1, Dec 12 2026; src/tray.js) --------
let trayHandle = null;
function loadMacShare() {
  if (!isMac) return null;
  // Packed app: Resources/cue-share (scripts/after-pack.js). From source: `node scripts/build-mac-share.js`.
  const files = [path.join(process.resourcesPath || '', 'cue-share', 'cue_share.node'), path.join(__dirname, 'native', 'mac-share', 'build', 'cue_share.node')];
  for (const file of files) {
    try { if (fs.existsSync(file)) return require(file); } catch (e) { recordEvent({ level: 'error', event: 'mac_share_load_failed', msg: e.message, frame: 'loadMacShare', context: {} }); }
  }
  return null;
}
function showFromTray() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  send('panel:show', {});
}
function trayPanelIsDark() {
  if (process.platform === 'linux') return cueTray.linuxPanelIsDark({ desktop: process.env.XDG_CURRENT_DESKTOP, prefersDark: nativeTheme.shouldUseDarkColors });
  return true; // Windows: the default taskbar is dark; the registry answer follows (createTrayOnce)
}
let trayTried = false;
function createTrayOnce() {
  if (trayTried) return;
  trayTried = true;
  try {
    // src/tray.js: while cue's window is hidden from captures, a macOS item stays only when the window server
    // confirms captures leave it out, and Windows gets no tray icon (owner D1 condition, Dec 12 2026).
    trayHandle = cueTray.createCueTray({
      Tray, Menu, nativeImage, platform: process.platform,
      protect: captureProtectionOn(),
      macShare: loadMacShare(),
      darkPanel: trayPanelIsDark(),
      onShow: showFromTray,
      onReport: report.openReport,
      onQuit: () => app.quit(),
      onRemoved: (reason) => recordEvent({ level: 'info', event: 'tray_removed_protected', msg: reason, frame: 'createTrayOnce', context: {} }),
      log: (msg) => console.log('[tray]', msg),
    });
  } catch (e) {
    recordEvent({ level: 'error', event: 'tray_failed', msg: e.message, frame: 'createTrayOnce', context: {} });
    return;
  }
  if (!trayHandle) return;
  if (isWindows) {
    const readTaskbar = () => require('child_process').execFile('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize', '/v', 'SystemUsesLightTheme'], { windowsHide: true }, (err, out) => {
      if (!err && trayHandle) trayHandle.setDarkPanel(cueTray.windowsTaskbarIsDark(out));
    });
    readTaskbar();
    nativeTheme.on('updated', readTaskbar);
  } else if (process.platform === 'linux') {
    nativeTheme.on('updated', () => { if (trayHandle) trayHandle.setDarkPanel(trayPanelIsDark()); });
  }
}

// -------- updates --------
// publik-updater.cjs checks publik's signed update feed at launch and every 24 h, downloads an update in
// the background and asks to restart. Its messages (the restart question, the result of "Check for
// Updates…" in Settings) appear in cue's own window, like the assistant access request (src/applink.js):
// cue hides its Dock icon, so a native dialog would not come forward and could not be clicked. A message
// that arrives before the window exists (an update found during the sign-in) waits for the window.
let updates = null;
let updateMessageSeq = 0;
const updateMessages = new Map(); // id -> { message, resolve, sent }

function sendUpdateMessages() {
  if (!win || win.isDestroyed() || win.webContents.isLoading()) return;
  for (const [id, m] of updateMessages) {
    if (m.sent) continue;
    m.sent = true;
    win.webContents.send('updates:message', { id, ...m.message });
  }
}

function resendUpdateMessages() {
  for (const m of updateMessages.values()) m.sent = false;
  sendUpdateMessages();
}

function showUpdateMessage(options) {
  const buttons = (options.buttons && options.buttons.length ? options.buttons : ['OK']).map(String);
  const message = {
    title: String(options.title || ''),
    message: String(options.message || ''),
    detail: String(options.detail || ''),
    buttons,
    defaultId: Number.isInteger(options.defaultId) ? options.defaultId : 0,
    cancelId: Number.isInteger(options.cancelId) ? options.cancelId : buttons.length - 1,
  };
  return new Promise((resolve) => {
    updateMessages.set(`update-${++updateMessageSeq}`, { message, resolve, sent: false });
    sendUpdateMessages();
  });
}

ipcMain.on('updates:response', (_event, payload) => {
  const m = payload && updateMessages.get(payload.id);
  if (!m) return;
  updateMessages.delete(payload.id);
  const n = Number(payload.response);
  m.resolve({ response: Number.isInteger(n) && n >= 0 && n < m.message.buttons.length ? n : m.message.cancelId });
});
ipcMain.on('updates:check', () => { if (updates) updates.checkNow(); });

// -------- lifecycle --------
app.whenReady().then(async () => {
  // Updates first: before the sign-in gate and before anything that can open the microphone or look at
  // the screen. A test build of the CI updater proof runs only the update check here and exits, so a
  // test run never reaches the gate, the permission requests, the window, the mic or a screenshot.
  updates = startUpdates({ slug: 'cue', appName: 'cue', menu: false, show: showUpdateMessage });
  if (updates.testHook) return;

  // macOS, run from another folder than Applications: offer to move there, once per start (owner, Dec 12
  // 2026; src/move-to-applications.js). After a move cue quits here and starts again from Applications.
  if (isMac && await offerMoveToApplications({ app, dialog, log: (msg) => console.log('[cue]', msg) })) return;

  // Sign in with publik, before any other window. The gate shows its screens
  // in a small window and resolves once this computer is signed in, with no
  // pay screen (src/publik.js ensureSignedIn). It also
  // starts usage telemetry: app_opened now, active_session every 30 minutes,
  // counts only; DO_NOT_TRACK=1 turns it off. PUBLIK_SELF_TEST=1 prints the
  // self-test line and exits inside it. Closing the gate window quits cue.
  const gateUI = electronGateUI({ appName: 'cue', width: 480, height: 380 });
  let gate = null;
  try {
    gate = await publikModule.ensureSignedIn(gateUI);
  } catch (e) {
    recordEvent({ level: 'error', event: 'publik_gate_failed', msg: e.message, frame: 'whenReady', context: {} });
  }
  gateUI.close();
  if (!gate) { app.quit(); return; }
  publikApplyGate(gate);

  if (isMac) {
    const allGranted = await requestPermissions();
    if (!allGranted) {
      // Show the permissions gate — the dock stays visible so the user can find the app
      createPermissionsWindow();
      app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createPermissionsWindow(); });
      return;
    }
  } else if (isWindows) {
    // Windows has no OS-level modal permission dialog to block startup on —
    // there is no askForMediaAccess() equivalent, and the only way to change
    // the mic toggle is to leave the app and use Settings — so unlike macOS
    // this never withholds the main window. It surfaces the same in-app
    // gate as an informational window alongside the app instead of leaving
    // the user with no option at all to see or act on the permission state
    // ("not able to give permission ... coz there is no option").
    const allGranted = await requestPermissions();
    if (!allGranted) {
      createPermissionsWindow();
    }
  }

  launchApp();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  // Quitting mid-meeting is a pause, not an end: the meeting stays open on disk
  // so a relaunch within the resume window picks it back up (a stale one is
  // closed and its notes written at the next launch). Just get the bytes down.
  if (meetingMemory) meetingMemory.flush();
  // Best effort, deliberately not blocking the quit: the library also removes
  // the instance file from a `process.on('exit')` handler, and a file left
  // behind is harmless anyway because readers check whether the PID is alive.
  // Delaying shutdown to tidy a directory would be the wrong trade.
  stopAppLink();
  stopSlideLoop();
  if (whisperModelManager?.activeDownload) {
    whisperModelManager.cancelDownload(whisperModelManager.activeDownload.modelId);
  }
  if (localWhisperTranscriber) localWhisperTranscriber.forceStop().catch(() => {});
});
app.on('window-all-closed', (e) => {
  // Don't quit while the permissions window is open — the user may be in System Settings
  if (permWin) { e.preventDefault(); return; }
  // The publik gate window closes before the first app window exists (the
  // permission checks run in between); that gap is not a quit. Closing the
  // gate by hand quits through the gate itself (src/publik-gate.js).
  if (!appLaunched) return;
  app.quit();
});
