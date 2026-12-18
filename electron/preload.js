const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('popup', {
  // Takes a screenshot of the screen and returns all the text found on it.
  captureScreenText: () => ipcRenderer.invoke('ss:capture'),
  // Permission checks (macOS). Resolve to { ok, message }.
  checkScreenAccess: () => ipcRenderer.invoke('perm:screen'),
  checkMicAccess: () => ipcRenderer.invoke('perm:mic'),
  platform: process.platform,
  // Global keyboard shortcuts (mic / speaker / ss) arrive here.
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
