
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('popup', {
  // Existing SS screenshot: captures screen and returns extracted text.
  captureScreenText: () => ipcRenderer.invoke('ss:capture'),

  // New screen-question capture for Ask AI.
  captureQuestionScreenText: () => ipcRenderer.invoke('ss:capture-question'),

  // Permission checks (macOS). Resolve to { ok, message }.
  checkScreenAccess: () => ipcRenderer.invoke('perm:screen'),
  checkMicAccess: () => ipcRenderer.invoke('perm:mic'),

  platform: process.platform,

  // Global keyboard shortcuts (mic / speaker / ss / screen-question).
  onShortcut: (cb) => {
    const handler = (_e, action) => cb(action);
    ipcRenderer.on('shortcut', handler);
    return () => ipcRenderer.removeListener('shortcut', handler);
  },

  // Saved data (e.g. Ask AI chat history) in the app's user-data folder.
  loadStore: (name) => ipcRenderer.invoke('store:get', name),
  saveStore: (name, data) => ipcRenderer.invoke('store:set', name, data),

  // Settings saved on this machine (OpenAI key).
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (values) => ipcRenderer.invoke('settings:set', values),
});
