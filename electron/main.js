// const path = require('path');
// const {
//   app, BrowserWindow, globalShortcut, session, desktopCapturer, systemPreferences, ipcMain, screen, shell,
// } = require('electron');
// require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
// const { createWorker } = require('tesseract.js');

// const fs = require('fs');

// // Dev (`npm run dev`): the page comes from Vite and the API runs as its own process.
// // Packaged app (.dmg / .exe): the API runs right here inside Electron and serves the built page.
// const urlArg = process.argv.find((a) => a.startsWith('--popup-url='));
// let URL = (urlArg && urlArg.slice('--popup-url='.length))
//   || process.env.POPUP_URL
//   || (process.env.SERVE_CLIENT ? `http://127.0.0.1:${process.env.PORT || 5000}` : 'http://127.0.0.1:5173');
// const EMBEDDED = app.isPackaged && !urlArg && !process.env.POPUP_URL;
// const IS_MAC = process.platform === 'darwin';
// const APP_NAME = app.isPackaged ? app.getName() : 'Electron';

// // Files that must sit outside app.asar to be readable by worker threads (OCR).
// const unpacked = (p) => p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

// // Per-machine settings (the OpenAI key), saved in the app's user-data folder.
// const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
// function readSettings() {
//   try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { return {}; }
// }
// function writeSettings(next) {
//   const merged = { ...readSettings(), ...next };
//   fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
//   fs.writeFileSync(settingsFile(), JSON.stringify(merged, null, 2), { mode: 0o600 });
//   return merged;
// }
// ipcMain.handle('settings:get', () => {
//   const { openaiKey = '', engine = 'local', model = 'Xenova/whisper-base', language = '' } = readSettings();
//   return { openaiKey, engine, model, language, hasEnvKey: Boolean(process.env.OPENAI_API_KEY) };
// });
// ipcMain.handle('settings:set', (_e, v = {}) => {
//   const clean = {};
//   if ('openaiKey' in v) clean.openaiKey = String(v.openaiKey || '').trim();
//   if (['local', 'openai'].includes(v.engine)) clean.engine = v.engine;
//   if (['Xenova/whisper-tiny', 'Xenova/whisper-base', 'Xenova/whisper-small'].includes(v.model)) clean.model = v.model;
//   if ('language' in v) clean.language = String(v.language || '').trim().toLowerCase();
//   writeSettings(clean);
//   return true;
// });

// // macOS: screen capture (needed for both SS and Speaker) requires Screen Recording permission.
// const SCREEN_SETTINGS = 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';
// const SCREEN_MSG = 'macOS blocked screen capture. In System Settings > Privacy & Security > '
//   + `Screen & System Audio Recording, turn on "${APP_NAME}", then quit the app (Cmd+Q) and open it again.`;

// async function getScreenSources(thumbnailSize = { width: 0, height: 0 }) {
//   try {
//     const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize });
//     if (!sources.length) throw new Error('no screens');
//     return sources;
//   } catch (err) {
//     if (IS_MAC) {
//       shell.openExternal(SCREEN_SETTINGS);
//       throw new Error(SCREEN_MSG);
//     }
//     throw new Error(`Could not capture the screen: ${err.message}`);
//   }
// }

// // Called by the popup before Speaker/SS so it can show a clear message instead of a cryptic error.
// ipcMain.handle('perm:screen', async () => {
//   if (!IS_MAC) return { ok: true };
//   const status = systemPreferences.getMediaAccessStatus('screen');
//   if (status === 'granted') return { ok: true };
//   // Asking for sources makes macOS add "Electron" to the Screen Recording list.
//   await desktopCapturer.getSources({ types: ['screen'] }).catch(() => {});
//   shell.openExternal(SCREEN_SETTINGS);
//   return { ok: false, message: SCREEN_MSG };
// });

// ipcMain.handle('perm:mic', async () => {
//   if (!IS_MAC) return { ok: true };
//   const granted = await systemPreferences.askForMediaAccess('microphone').catch(() => false);
//   if (granted) return { ok: true };
//   shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone');
//   return {
//     ok: false,
//     message: 'macOS blocked the microphone. In System Settings > Privacy & Security > Microphone, '
//       + `turn on "${APP_NAME}", then restart the app.`,
//   };
// });
// // setContentProtection works on Windows 10 2004+ and macOS. It does nothing on Linux.
// const SUPPORTED = process.platform === 'win32' || process.platform === 'darwin';

// let win = null;

// function setupMediaPermissions() {
//   const ses = session.defaultSession;

//   // Allow the popup to use the microphone and screen/audio capture.
//   ses.setPermissionRequestHandler((_wc, permission, cb) => {
//     cb(['media', 'display-capture'].includes(permission));
//   });
//   ses.setPermissionCheckHandler((_wc, permission) => ['media', 'display-capture'].includes(permission));

//   // Speaker button: getDisplayMedia() is answered here with the system audio ("loopback").
//   // Windows: works out of the box. macOS 14.2+: needs "System Audio Recording" permission.
//   ses.setDisplayMediaRequestHandler(async (_req, cb) => {
//     try {
//       const sources = await getScreenSources();
//       cb({ video: sources[0], audio: 'loopback' });
//     } catch (err) {
//       console.error('System audio capture failed:', err);
//       cb({});
//     }
//   });
// }

// // SS button: screenshot the screen the popup is on, then read the text with OCR (offline, English).
// // The popup itself is hidden from capture, so it never shows up in its own screenshot.
// let ocrWorker = null;
// async function getOcr() {
//   if (!ocrWorker) {
//     const langPath = unpacked(path.join(path.dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int'));
//     ocrWorker = await createWorker('eng', 1, { langPath, cachePath: app.getPath('userData') });
//   }
//   return ocrWorker;
// }

// // Drop the garbage OCR produces from icons, images and wallpaper: keep only lines Tesseract is
// // fairly sure about and that contain real words.
// const MIN_CONFIDENCE = 60;
// function cleanOcr(data) {
//   const lines = (data.blocks || []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines));
//   if (!lines.length) return (data.text || '').trim();
//   return lines
//     .filter((l) => l.confidence >= MIN_CONFIDENCE)
//     .map((l) => l.text.trim())
//     .filter((t) => (t.match(/[A-Za-z0-9]/g) || []).length >= 3 && /[A-Za-z]{2,}/.test(t))
//     .join('\n');
// }

// ipcMain.handle('ss:capture', async () => {
//   const display = win ? screen.getDisplayMatching(win.getBounds()) : screen.getPrimaryDisplay();
//   const { width, height } = display.size;
//   const sources = await getScreenSources({
//     width: Math.round(width * display.scaleFactor),
//     height: Math.round(height * display.scaleFactor),
//   });
//   const source = sources.find((s) => s.display_id === String(display.id)) || sources[0];
//   if (!source || source.thumbnail.isEmpty()) {
//     if (IS_MAC) shell.openExternal(SCREEN_SETTINGS);
//     throw new Error(IS_MAC ? SCREEN_MSG : 'Screenshot came back empty.');
//   }
//   const worker = await getOcr();
//   const { data } = await worker.recognize(source.thumbnail.toPNG(), {}, { text: true, blocks: true });
//   return cleanOcr(data);
// });

// function createPopup() {
//   win = new BrowserWindow({
//     width: 440,
//     height: 620,
//     minWidth: 320,
//     minHeight: 360,
//     show: false,
//     alwaysOnTop: true,
//     frame: true,
//     focusable: true,
//     resizable: true,
//     title: 'Private Notes',
//     backgroundColor: '#12141a',
//     webPreferences: {
//       preload: path.join(__dirname, 'preload.js'),
//       contextIsolation: true,
//       nodeIntegration: false,
//       additionalArguments: SUPPORTED ? ['--content-protected'] : [],
//     },
//   });

//   // The key line: exclude this window from screenshots and screen recording.
//   // Windows -> SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)
//   // macOS   -> NSWindow.sharingType = .none
//   win.setContentProtection(true);

//   win.once('ready-to-show', () => {
//     win.show();
//     win.focus();
//   });

//   win.webContents.on('did-fail-load', (_e, code, desc, url) => {
//     console.warn(`Load failed (${code} ${desc}) for ${url}, retrying in 1s...`);
//     setTimeout(() => !win.isDestroyed() && win.loadURL(URL), 1000);
//   });

//   win.webContents.on('before-input-event', (_e, input) => {
//     if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools({ mode: 'detach' });
//   });

//   // Mirror popup errors into the terminal so problems are visible.
//   win.webContents.on('console-message', (e) => {
//     if (e.level === 'error' || e.level === 'warning') console.log(`[popup ${e.level}] ${e.message}`);
//   });
//   win.webContents.on('render-process-gone', (_e, d) => console.error('Popup renderer crashed:', d.reason));

//   win.on('closed', () => { win = null; });

//   win.loadURL(URL);
//   if (!SUPPORTED) console.warn('Content protection is not supported on this OS; the popup will be visible in screenshots.');
// }

// // Global keyboard shortcuts: work even when the popup isn't focused.
// // Cmd on macOS / Ctrl on Windows. Option (⌥) on macOS / Alt on Windows.
// const SHORTCUTS = {
//   'CommandOrControl+Shift+H': () => toggle(),          // show / hide
//   'CommandOrControl+Alt+M': () => win?.minimize(),     // minimize
//   'CommandOrControl+Alt+Q': () => app.quit(),          // close the app
//   'CommandOrControl+Alt+1': () => sendShortcut('mic'),
//   'CommandOrControl+Alt+2': () => sendShortcut('speaker'),
//   'CommandOrControl+Alt+3': () => sendShortcut('ss'),
// };

// function sendShortcut(action) {
//   if (!win) createPopup();
//   // Restore the window if it was minimized/hidden so the result is visible (without stealing focus).
//   if (win.isMinimized()) win.restore();
//   if (!win.isVisible()) win.showInactive();
//   win.webContents.send('shortcut', action);
// }

// function registerShortcuts() {
//   for (const [keys, fn] of Object.entries(SHORTCUTS)) {
//     if (!globalShortcut.register(keys, fn)) console.warn(`Shortcut ${keys} is already used by another app.`);
//   }
// }

// function toggle() {
//   if (!win) return createPopup();
//   if (win.isMinimized()) { win.restore(); win.focus(); return; }
//   if (win.isVisible() && win.isFocused()) return win.hide();
//   win.show();
//   win.focus();
// }

// if (!app.requestSingleInstanceLock()) {
//   console.log('The popup is already running from an earlier start. Close it (or quit Electron) and run again to load new code.');
//   app.quit();
// } else {
//   app.on('second-instance', () => toggle());

//   app.whenReady().then(async () => {
//     if (EMBEDDED) {
//       const { startServer } = require('../server/app');
//       const port = await startServer({ port: 0, staticDir: path.join(__dirname, '..', 'dist') });
//       URL = `http://127.0.0.1:${port}`;
//     }
//     setupMediaPermissions();
//     createPopup();
//     registerShortcuts();
//     app.on('activate', () => { if (!win) createPopup(); });
//   });

//   app.on('will-quit', () => {
//     globalShortcut.unregisterAll();
//     ocrWorker?.terminate();
//   });
//   app.on('window-all-closed', () => {
//     if (process.platform !== 'darwin') app.quit();
//   });
// }
