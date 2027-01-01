const { contextBridge, ipcRenderer } = require('electron');
const platform = process.platform;

// The permission window has the page "Report a Bug" itself. cue's bar opens it in a window of its own (src/report.js).
if (location.pathname.endsWith('/permissions.html')) require('./src/report-preload.cjs');

contextBridge.exposeInMainWorld('cue', {
  platform,
  // cue's window is kept out of captures (main.js captureProtectionOn): the page shows no native tooltips.
  captureProtected: process.argv.includes('--cue-capture-protected'),
  eyeContactGet: () => ipcRenderer.invoke('eye-contact:get'),
  cueCameraChange: (install) => ipcRenderer.invoke('eye-contact:camera', install),
  eyeContactSet: (patch) => ipcRenderer.invoke('eye-contact:set', patch),
  eyeContactMove: () => ipcRenderer.invoke('eye-contact:move'),
  eyeContactReading: (reading) => ipcRenderer.send('eye-contact:reading', reading),
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  settingsSet: (patch) => ipcRenderer.invoke('settings:set', patch),
  whisperModels: () => ipcRenderer.invoke('whisper:models'),
  whisperModelDownload: (modelId) => ipcRenderer.invoke('whisper:model-download', modelId),
  whisperModelCancel: (modelId) => ipcRenderer.invoke('whisper:model-cancel', modelId),
  whisperModelDelete: (modelId) => ipcRenderer.invoke('whisper:model-delete', modelId),
  whisperModelImport: (modelId) => ipcRenderer.invoke('whisper:model-import', modelId),
  platformInfo: () => ipcRenderer.invoke('platform:info'),
  ask: (payload) => ipcRenderer.send('ask', payload),
  captureToggle: () => ipcRenderer.invoke('capture:toggle').catch((err) => {
    console.error('[cue] captureToggle error', err);
    return false;
  }),
  captureState: () => ipcRenderer.invoke('capture:state'),
  micPcm: (arrayBuffer) => ipcRenderer.send('mic:pcm', arrayBuffer),
  systemPcm: (arrayBuffer) => ipcRenderer.send('system:pcm', arrayBuffer),
  setIgnoreMouse: (v) => ipcRenderer.send('mouse:ignore', v),
  setWindowShape: (rects) => ipcRenderer.send('window:shape', rects),
  copyText: (text) => ipcRenderer.send('clipboard:write', text),
  checkScreen: () => ipcRenderer.invoke('screen:check'),
  windowDragStart: () => ipcRenderer.send('window:drag-start'),
  windowDragEnd: () => ipcRenderer.send('window:drag-end'),
  clearTranscript: () => ipcRenderer.invoke('transcript:clear'),
  slidesList: () => ipcRenderer.invoke('slides:list'),
  slidesState: () => ipcRenderer.invoke('slides:state'),
  slidesClear: () => ipcRenderer.invoke('slides:clear'),
  openPane: (url) => ipcRenderer.send('open-pane', url),
  publikState: () => ipcRenderer.invoke('publik:state'),
  publikAcceptDisclosure: () => ipcRenderer.invoke('publik:accept-disclosure'),
  publikReconnect: () => ipcRenderer.invoke('publik:reconnect'),
  publikRefresh: () => ipcRenderer.invoke('publik:refresh'),
  publikDisconnect: () => ipcRenderer.invoke('publik:disconnect'),
  publikCardSeen: () => ipcRenderer.invoke('publik:card-seen'),
  publikOpen: (url) => ipcRenderer.send('publik:open', url),
  appLinkState: () => ipcRenderer.invoke('applink:state'),
  appLinkRevoke: (callerId) => ipcRenderer.invoke('applink:revoke', callerId),
  appLinkConsentRespond: (id, allowed) => ipcRenderer.send('applink:consent-response', { id, allowed }),
  pickProfileDocument: () => ipcRenderer.invoke('profile:pickDocument'),
  quit: () => ipcRenderer.send('app:quit'),
  reportOpen: () => ipcRenderer.send('report:open'),
  reportPage: (name) => ipcRenderer.send('report:page', name),
  updatesCheck: () => ipcRenderer.send('updates:check'),
  updatesRespond: (id, response) => ipcRenderer.send('updates:response', { id, response }),
  permissionsCheck: (quiet) => ipcRenderer.invoke('permissions:check', quiet),
  permissionsRequest: () => ipcRenderer.invoke('permissions:request'),
  permissionsContinue: () => ipcRenderer.send('permissions:continue'),
  permissionsRestart: () => ipcRenderer.send('permissions:restart'),
  log: (msg) => ipcRenderer.send('log', msg),
  on: (channel, cb) => {
    const allowed = ['capture:state', 'llm:start', 'llm:thinking', 'llm:token', 'llm:restart', 'llm:done', 'llm:error', 'status', 'transcript', 'transcript:restore', 'stt:interim', 'stt:final', 'stt:status', 'vad:state', 'eye-contact:state', 'applink:consent-request', 'hide:toggle', 'panel:show', 'whisper:download-progress', 'whisper:models-changed', 'publik:state', 'slides:update', 'cursor:point', 'answers:restore', 'updates:message'];
    if (!allowed.includes(channel)) return;
    ipcRenderer.on(channel, (_e, data) => cb(data));
  }
});
