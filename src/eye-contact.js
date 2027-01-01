const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createContext, updateContext, contextAt, CONTEXT_HEARTBEAT_MS } = require('./eye-contact-context');

const MAX_RESTARTS = 2;
const START_TIMEOUT_MS = 20000;
const STATUS_TIMEOUT_MS = 4000;
const STOP_TIMEOUT_MS = 1500;
const FORCE_STOP_TIMEOUT_MS = 1000;
// The engine fades out in about an eighth of a second, plus the frames on their way through it.
const FADE_OUT_MS = 250;
const MAX_LINE_LENGTH = 65536;

const ADVICE = {
  too_dark: 'Eye contact is paused: it is too dark. Try adding a light in front of you.',
  backlit: 'Eye contact is paused: the light behind you is too bright. Try moving it in front of you.',
  glasses_glare: 'Eye contact is paused: glare on your glasses. Try moving the light to the side.',
  too_far: 'Eye contact is paused: you are too far from the camera. Try sitting closer.',
  face_turned: 'Eye contact is paused: your face is turned away. Try facing the camera.',
  no_face: 'Eye contact is paused: it cannot see your face. Check that you are in the camera frame.'
};

function normalizeEyeContact(value) {
  // Settings saved while there was a strength slider: at 0 it changed nothing, so that is off.
  const zeroStrength = Number.isFinite(value?.strength) && value.strength <= 0;
  return {
    enabled: value?.enabled === true && !zeroStrength,
    camera: typeof value?.camera === 'string' ? value.camera.slice(0, 512) : '',
    display: Number.isSafeInteger(value?.display) ? value.display : null,
    narrow: value?.narrow === true
  };
}

function locateHelper({ packaged, resourcesPath, appPath, platform, env }) {
  const filename = platform === 'win32' ? 'cue-eye.exe' : 'cue-eye';
  const native = path.join(appPath, 'native', 'eye-contact');
  if (packaged) return path.join(resourcesPath, 'eye-contact', filename);
  return env.CUE_EYE_HELPER || ['release', 'debug'].map((profile) =>
    path.join(native, 'target', profile, filename)).find((candidate) => fs.existsSync(candidate));
}

class EyeContact {
  constructor({ helper, supported, publish, virtualEnabled = () => true, env = process.env }) {
    this.helper = helper;
    this.supported = supported;
    this.publish = publish;
    this.virtualEnabled = virtualEnabled;
    this.env = env;
    this.settings = normalizeEyeContact();
    this.context = createContext();
    this.reading = false;
    this.view = { phase: 'off', virtual: 'unknown', advice: '', suggestMove: false, cameras: [], camera: '', retrying: false };
  }

  updateView(patch) {
    const next = { ...this.view, ...patch };
    if (Object.keys(patch).every((key) => next[key] === this.view[key])) return;
    this.view = next;
    this.publish(next);
  }

  // `fade`: the person used the switch, so the picture fades back before the engine stops.
  // Every other caller (quit, window gone) stops it at once.
  configure(settings, { fade = false } = {}) {
    const previous = this.settings;
    this.settings = normalizeEyeContact(settings);
    if (!this.settings.enabled) {
      if (!fade) this.stop();
      else if (previous.enabled) this.switchOff();
    } else if (this.fade && this.fade.cameras.includes(this.settings.camera)) {
      this.switchBackOn();
    } else if (!previous.enabled || previous.camera !== this.settings.camera) {
      this.restarts = 0;
      this.startAfterStop();
    }
  }

  switchOff() {
    const { phase, advice, virtual } = this.view;
    // Only a picture that is being corrected can jump.
    if (!this.child?.stdin.writable || (phase !== 'running' && phase !== 'paused')) {
      this.stop();
      return;
    }
    clearTimeout(this.watchdog);
    this.clearSuggestion();
    this.write({ cmd: 'set', enabled: false });
    this.fade = {
      shown: { phase, advice, virtual },
      // What the engine was asked for, and what it uses. Another camera picked while off must not be lost.
      cameras: [this.asked, this.view.camera],
      timer: setTimeout(() => this.stop(), FADE_OUT_MS)
    };
    this.updateView({ phase: 'off', advice: '' });
  }

  switchBackOn() {
    const { shown, timer } = this.fade;
    clearTimeout(timer);
    this.fade = null;
    this.write({ cmd: 'set', enabled: true });
    this.statusDeadline();
    this.updateView(shown);
  }

  statusDeadline() {
    this.phaseDeadline(STATUS_TIMEOUT_MS, () => {
      // The preview can close without a protocol event. Let it stay closed.
      if (this.sink === 'preview') this.fail(false, 'preview-stopped');
      else this.fail(true);
    });
  }

  async startAfterStop() {
    const request = this.stop();
    await request;
    if (request === this.stopping && this.settings.enabled) this.start();
  }

  start() {
    if (!this.supported || !this.helper || !fs.existsSync(this.helper)) {
      this.updateView({ phase: 'unavailable', virtual: 'unavailable', retrying: false });
      return;
    }
    this.updateView({ phase: 'starting', advice: '', suggestMove: false, virtual: 'unknown', retrying: false });
    const child = spawn(this.helper, [], {
      env: this.env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'ignore']
    });
    this.child = child;
    // Kept across a quick off and on, when the setting can change but the engine does not.
    this.asked = this.settings.camera;
    this.sink = null;
    this.lastContext = null;
    this.lastContextSent = -Infinity;
    this.phaseDeadline(START_TIMEOUT_MS);
    this.contextTimer = setInterval(() => this.sendContext(), 100);
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (this.child !== child) return;
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (line.length > MAX_LINE_LENGTH) { this.fail(true); return; }
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event && this.child === child) this.onEvent(event);
      }
      if (buffer.length > MAX_LINE_LENGTH && this.child === child) this.fail(true);
    });
    child.stdin.on('error', () => {});
    child.on('error', () => { if (this.child === child) this.fail(true); });
    child.on('close', () => {
      if (this.child === child) {
        this.killGroup(child);
        this.fail(true);
      }
    });
    this.write({ cmd: 'list_cameras' });
    this.write({ cmd: 'set', enabled: true });
    this.sendContext();
  }

  write(command) {
    if (this.child?.stdin.writable) this.child.stdin.write(JSON.stringify(command) + '\n');
  }

  callEvent(event) {
    this.context = updateContext(this.context, event, performance.now());
    this.sendContext();
  }

  sendContext() {
    if (!this.child) return;
    const now = performance.now();
    const state = contextAt(this.context, now);
    if (state !== this.lastContext || now - this.lastContextSent >= CONTEXT_HEARTBEAT_MS) {
      this.write({ cmd: 'context', state });
      this.lastContext = state;
      this.lastContextSent = now;
      if (state !== 'speaking' && state !== 'asked') this.clearSuggestion();
    }
  }

  startSink(sink) {
    this.sink = sink;
    this.phaseDeadline(START_TIMEOUT_MS);
    this.write({ cmd: 'start', camera: this.view.camera, width: 1280, height: 720, fps: 30, sink });
  }

  onEvent(event) {
    if (this.fade) {
      if (event.ev === 'error') this.stop();
      return;
    }
    if (event.ev === 'cameras' && !this.sink) {
      const items = Array.isArray(event.items) ? event.items : [];
      const cameras = items.filter((item) => typeof item?.id === 'string' && typeof item.name === 'string' &&
        !/^cue camera\b/i.test(item.name.trim()) && item.id.length > 0 && item.id.length <= 512)
        .map(({ id, name }) => ({ id, name: name.slice(0, 160) }));
      const camera = cameras.find(({ id }) => id === this.settings.camera)?.id ?? cameras[0]?.id ?? '';
      this.updateView({ cameras, camera });
      if (!camera) this.fail(false);
      else if (this.virtualEnabled()) this.startSink('virtual');
      else {
        this.updateView({ virtual: 'unavailable' });
        this.startSink('preview');
      }
    } else if (event.ev === 'status' && this.sink === 'virtual' &&
        (event.state === 'waiting' || event.state === 'viewer_unknown')) {
      this.phaseDeadline(STATUS_TIMEOUT_MS);
      this.clearSuggestion();
      this.updateView({ phase: event.state, virtual: 'available', advice: '' });
    } else if (event.ev === 'status' && this.sink === 'virtual' && event.state === 'starting') {
      if (this.view.phase === 'waiting' || this.view.phase === 'viewer_unknown') {
        this.phaseDeadline(START_TIMEOUT_MS);
        this.updateView({ phase: 'starting', advice: '' });
      }
    } else if (event.ev === 'status' && this.sink && (event.advice === 'ok' || Object.hasOwn(ADVICE, event.advice))) {
      this.statusDeadline();
      const advice = ADVICE[event.advice] || '';
      this.updateView({ phase: advice ? 'paused' : 'running', advice, virtual: this.sink === 'virtual' ? 'available' : 'unavailable' });
      this.observeGaze(event.gaze, advice);
    } else if (event.ev === 'error') {
      if (event.code === 'virtual_unavailable' && this.sink === 'virtual') {
        this.clearSuggestion();
        this.updateView({ phase: 'starting', virtual: 'unavailable', advice: '' });
        this.startSink('preview');
      } else if (event.code === 'camera_list' || event.code === 'start_failed' || event.code === 'capture_ended') {
        this.fail(false);
      }
    }
  }

  setReading(reading) {
    this.reading = reading;
    if (!reading) this.clearSuggestion();
  }

  clearSuggestion() {
    this.gazeStart = null;
    this.gazeLast = null;
    this.suggestionDismissed = false;
    this.updateView({ suggestMove: false });
  }

  dismissSuggestion() {
    this.suggestionDismissed = true;
    this.updateView({ suggestMove: false });
  }

  observeGaze(gaze, advice) {
    const now = performance.now();
    const aboveLimit = Array.isArray(gaze) && gaze.length === 2 && gaze.every(Number.isFinite) && Math.hypot(...gaze) > 12;
    if (!this.reading || advice || !aboveLimit || !['asked', 'speaking'].includes(contextAt(this.context, now))) {
      this.clearSuggestion();
      return;
    }
    if (this.gazeLast == null || now - this.gazeLast > 1200) this.gazeStart = now;
    this.gazeLast = now;
    if (!this.suggestionDismissed && now - this.gazeStart >= 1500) this.updateView({ suggestMove: true });
  }

  phaseDeadline(timeout, onTimeout = () => this.fail(true)) {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(onTimeout, timeout);
  }

  async fail(retry, phase = retry ? 'crashed' : 'camera-error') {
    // Switched off and fading: nothing to report or restart.
    if (!this.settings.enabled) { this.stop(); return; }
    const stopping = this.stop({ keepView: true });
    const retrying = retry && this.restarts < MAX_RESTARTS;
    this.updateView({ phase, advice: '', suggestMove: false, retrying });
    await stopping;
    if (stopping !== this.stopping || !this.settings.enabled || !retrying) return;
    this.restarts += 1;
    this.restartTimer = setTimeout(() => this.start(), this.restarts * 1000);
  }

  killGroup(child) {
    if (process.platform !== 'win32' && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    }
  }

  stop({ keepView = false } = {}) {
    clearTimeout(this.restartTimer);
    clearTimeout(this.watchdog);
    clearInterval(this.contextTimer);
    clearTimeout(this.fade?.timer);
    this.fade = null;
    this.clearSuggestion();
    if (!keepView) this.updateView({ phase: 'off', virtual: 'unknown', advice: '', retrying: false });
    const child = this.child;
    if (!child) {
      // Invalidate any pending restart while still waiting for the old child.
      this.stopping = Promise.resolve(this.stopping).then(() => {});
      return this.stopping;
    }
    this.child = null;
    this.stopping = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) { resolve(); return; }
      let forcedTimeout;
      const timeout = setTimeout(() => {
        if (process.platform === 'win32') {
          const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
          killer.on('error', () => child.kill('SIGKILL'));
        } else {
          this.killGroup(child);
        }
        forcedTimeout = setTimeout(resolve, FORCE_STOP_TIMEOUT_MS);
      }, STOP_TIMEOUT_MS);
      child.once('close', () => {
        clearTimeout(timeout);
        clearTimeout(forcedTimeout);
        resolve();
      });
      if (child.stdin.writable) child.stdin.end('{"cmd":"stop"}\n');
    });
    return this.stopping;
  }
}

module.exports = { EyeContact, locateHelper, normalizeEyeContact };
