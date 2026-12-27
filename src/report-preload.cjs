// The bridge of the page "Report a Bug" (src/electron-report.cjs): the preload of its own window (src/report.js), and preload.js
// loads it for the permission window. publik-gate-preload.cjs has the same lines: a sandboxed preload cannot load a file.
const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('publikReportBridge', {
  info: ipcRenderer.sendSync('publik-report:info'),
  send: report => ipcRenderer.invoke('publik-report:send', report),
  keep: draft => ipcRenderer.send('publik-report:draft', draft),
  onOpen: open => { ipcRenderer.on('publik-report:open', () => open()); ipcRenderer.send('publik-report:ready') },
})
