const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('popup', {
  protected: process.argv.includes('--content-protected'),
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
  // Settings saved on this machine (OpenAI key).
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (values) => ipcRenderer.invoke('settings:set', values),
});
