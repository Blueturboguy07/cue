// publik-gate-preload.cjs — the bridge of the publik gate window (publik-gate): a button press and
// a bug report reach the main process. Nothing else is exposed to the page.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("publikGate", {
  press: (action) => ipcRenderer.send("publik-gate:press", String(action)),
});

// The page "Report a Bug" (electron-report.cjs, renderer/publik-report.js).
contextBridge.exposeInMainWorld("publikReportBridge", {
  info: ipcRenderer.sendSync("publik-report:info"),
  send: (report) => ipcRenderer.invoke("publik-report:send", report),
  keep: (draft) => ipcRenderer.send("publik-report:draft", draft),
  onOpen: (open) => { ipcRenderer.on("publik-report:open", () => open()); ipcRenderer.send("publik-report:ready"); },
});
