const path = require('path');
const { app, BrowserWindow, globalShortcut } = require('electron');

const URL = process.env.POPUP_URL || 'http://localhost:5173';
// setContentProtection works on Windows 10 2004+ and macOS. It does nothing on Linux.
const SUPPORTED = process.platform === 'win32' || process.platform === 'darwin';

function createPopup() {
  const win = new BrowserWindow({
    width: 420,
    height: 520,
    alwaysOnTop: true,
    resizable: true,
    title: 'Private Notes',
    backgroundColor: '#12141a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: SUPPORTED ? ['--content-protected'] : [],
    },
  });

  // The key line: exclude this window from screenshots and screen recording.
  // Windows -> SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)
  // macOS   -> NSWindow.sharingType = .none
  win.setContentProtection(true);

  win.loadURL(URL);
  if (!SUPPORTED) console.warn('Content protection is not supported on this OS; the popup will be visible in screenshots.');
  return win;
}

app.whenReady().then(() => {
  let win = createPopup();

  // Ctrl/Cmd+Shift+H toggles the popup.
  globalShortcut.register('CommandOrControl+Shift+H', () => {
    if (win.isDestroyed()) win = createPopup();
    else if (win.isVisible()) win.hide();
    else win.show();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) win = createPopup();
  });
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
