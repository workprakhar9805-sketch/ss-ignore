
const path = require('path');
const {
  app, BrowserWindow, globalShortcut, session, desktopCapturer, systemPreferences, ipcMain, screen, shell,
} = require('electron');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { createWorker } = require('tesseract.js');

const fs = require('fs');

// ---- Logging: everything goes to the terminal AND to a log file.
let logFile = null;
function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.map((p) => (p instanceof Error ? p.stack : String(p))).join(' ')}`;
  console.log(line);
  try {
    if (!logFile) {
      const dir = app.getPath('logs');
      fs.mkdirSync(dir, { recursive: true });
      logFile = path.join(dir, 'main.log');
    }
    fs.appendFileSync(logFile, `${line}\n`);
  } catch { /* ignore */ }
}
process.on('uncaughtException', (err) => log('UNCAUGHT', err));
process.on('unhandledRejection', (err) => log('UNHANDLED', err));

// Dev: Vite serves the page. Packaged app: API runs inside Electron.
const urlArg = process.argv.find((a) => a.startsWith('--popup-url='));
let URL = (urlArg && urlArg.slice('--popup-url='.length))
  || process.env.POPUP_URL
  || (process.env.SERVE_CLIENT ? `http://127.0.0.1:${process.env.PORT || 5000}` : 'http://127.0.0.1:5173');
const EMBEDDED = app.isPackaged && !urlArg && !process.env.POPUP_URL;
const IS_MAC = process.platform === 'darwin';
const LAUNCHED_AT_LOGIN = IS_MAC && app.getLoginItemSettings().wasOpenedAtLogin;
const APP_NAME = app.isPackaged ? app.getName() : 'Electron';

// Files that must sit outside app.asar to be readable by OCR worker threads.
const unpacked = (p) => p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

// Per-machine settings.
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { return {}; }
}
function writeSettings(next) {
  const merged = { ...readSettings(), ...next };
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(merged, null, 2), { mode: 0o600 });
  return merged;
}

// Small JSON stores.
const STORES = new Set(['ask-history']);
const storeFile = (name) => path.join(app.getPath('userData'), 'data', `${name}.json`);

ipcMain.handle('store:get', (_e, name) => {
  if (!STORES.has(name)) return null;
  try { return JSON.parse(fs.readFileSync(storeFile(name), 'utf8')); } catch { return null; }
});

ipcMain.handle('store:set', (_e, name, data) => {
  if (!STORES.has(name)) return false;
  fs.mkdirSync(path.dirname(storeFile(name)), { recursive: true });
  const tmp = `${storeFile(name)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, storeFile(name));
  return true;
});

ipcMain.handle('settings:get', () => {
  const {
    openaiKey = '', engine = 'local', model = 'Xenova/whisper-base', language = '',
    geminiKey = '', groqKey = '', groqModel = 'llama-3.3-70b-versatile',
  } = readSettings();
  let { geminiModel = 'auto' } = readSettings();
  if (geminiModel === 'gemini-2.5-flash') geminiModel = 'auto';

  return {
    openaiKey, engine, model, language, geminiKey, geminiModel, groqKey, groqModel,
    hasEnvKey: Boolean(process.env.OPENAI_API_KEY),
  };
});

ipcMain.handle('settings:set', (_e, v = {}) => {
  const clean = {};
  if ('openaiKey' in v) clean.openaiKey = String(v.openaiKey || '').trim();
  if (['local', 'openai'].includes(v.engine)) clean.engine = v.engine;
  if (['Xenova/whisper-tiny', 'Xenova/whisper-base', 'Xenova/whisper-small'].includes(v.model)) clean.model = v.model;
  if ('language' in v) clean.language = String(v.language || '').trim().toLowerCase();
  if ('geminiKey' in v) clean.geminiKey = String(v.geminiKey || '').trim();
  if ('geminiModel' in v) clean.geminiModel = String(v.geminiModel || '').trim() || 'auto';
  if ('groqKey' in v) clean.groqKey = String(v.groqKey || '').trim();
  if ('groqModel' in v) clean.groqModel = String(v.groqModel || '').trim() || 'llama-3.3-70b-versatile';
  writeSettings(clean);
  return true;
});

// macOS screen capture permission.
const SCREEN_SETTINGS = 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';
const SCREEN_MSG = 'macOS blocked screen capture. In System Settings > Privacy & Security > '
  + `Screen & System Audio Recording, turn on "${APP_NAME}", then quit the app (Cmd+Q) and open it again.`;

async function getScreenSources(thumbnailSize = { width: 0, height: 0 }) {
  try {
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize });
    if (!sources.length) throw new Error('no screens');
    return sources;
  } catch (err) {
    if (IS_MAC) {
      shell.openExternal(SCREEN_SETTINGS);
      throw new Error(SCREEN_MSG);
    }
    throw new Error(`Could not capture the screen: ${err.message}`);
  }
}

// Screen permission check.
ipcMain.handle('perm:screen', async () => {
  if (!IS_MAC) return { ok: true };
  const status = systemPreferences.getMediaAccessStatus('screen');
  if (status === 'granted') return { ok: true };
  await desktopCapturer.getSources({ types: ['screen'] }).catch(() => {});
  shell.openExternal(SCREEN_SETTINGS);
  return { ok: false, message: SCREEN_MSG };
});

ipcMain.handle('perm:mic', async () => {
  if (!IS_MAC) return { ok: true };
  const granted = await systemPreferences.askForMediaAccess('microphone').catch(() => false);
  if (granted) return { ok: true };
  shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone');
  return {
    ok: false,
    message: 'macOS blocked the microphone. In System Settings > Privacy & Security > Microphone, '
      + `turn on "${APP_NAME}", then restart the app.`,
  };
});

let win = null;

function setupMediaPermissions() {
  const ses = session.defaultSession;

  ses.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(['media', 'display-capture'].includes(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission) => ['media', 'display-capture'].includes(permission));

  ses.setDisplayMediaRequestHandler(async (_req, cb) => {
    try {
      const sources = await getScreenSources();
      cb({ video: sources[0], audio: 'loopback' });
    } catch (err) {
      console.error('System audio capture failed:', err);
      cb({});
    }
  });
}

// OCR worker.
let ocrWorker = null;

async function getOcr() {
  if (!ocrWorker) {
    const langPath = unpacked(path.join(path.dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int'));
    ocrWorker = await createWorker('eng', 1, {
      langPath,
      cachePath: app.getPath('userData'),
    });
  }
  return ocrWorker;
}

const MIN_CONFIDENCE = 60;

function cleanOcr(data) {
  const lines = (data.blocks || []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines));
  if (!lines.length) return (data.text || '').trim();

  return lines
    .filter((l) => l.confidence >= MIN_CONFIDENCE)
    .map((l) => l.text.trim())
    .filter((t) => (t.match(/[A-Za-z0-9]/g) || []).length >= 3 && /[A-Za-z]{2,}/.test(t))
    .join('\n');
}

// Existing SS capture: behaviour remains unchanged.
ipcMain.handle('ss:capture', async () => {
  const display = win ? screen.getDisplayMatching(win.getBounds()) : screen.getPrimaryDisplay();
  const { width, height } = display.size;

  const sources = await getScreenSources({
    width: Math.round(width * display.scaleFactor),
    height: Math.round(height * display.scaleFactor),
  });

  const source = sources.find((s) => s.display_id === String(display.id)) || sources[0];

  if (!source || source.thumbnail.isEmpty()) {
    if (IS_MAC) shell.openExternal(SCREEN_SETTINGS);
    throw new Error(IS_MAC ? SCREEN_MSG : 'Screenshot came back empty.');
  }

  const worker = await getOcr();
  const { data } = await worker.recognize(source.thumbnail.toPNG(), {}, { text: true, blocks: true });

  return cleanOcr(data);
});

// New capture handler for screen questions.
// Temporarily hides the popup so the screen underneath can be read.
ipcMain.handle('ss:capture-question', async () => {
  const popupWasVisible = Boolean(win && !win.isDestroyed() && win.isVisible());

  try {
    if (popupWasVisible) {
      win.hide();
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    // User has a single monitor, so capture the primary display.
    const display = screen.getPrimaryDisplay();
    const { width, height } = display.size;

    const sources = await getScreenSources({
      width: Math.round(width * display.scaleFactor),
      height: Math.round(height * display.scaleFactor),
    });

    const source = sources.find((s) => s.display_id === String(display.id)) || sources[0];

    if (!source || source.thumbnail.isEmpty()) {
      if (IS_MAC) shell.openExternal(SCREEN_SETTINGS);
      throw new Error(IS_MAC ? SCREEN_MSG : 'Screenshot came back empty.');
    }

    const worker = await getOcr();
    const { data } = await worker.recognize(
      source.thumbnail.toPNG(),
      {},
      { text: true, blocks: true }
    );

    return cleanOcr(data);
  } finally {
    if (popupWasVisible && win && !win.isDestroyed()) {
      win.showInactive();
    }
  }
});

// Replaces the window content with a readable error.
function showError(message) {
  log('Showing error:', message);
  if (!win || win.isDestroyed()) return;

  const esc = (t) => String(t).replace(/[&<>]/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
  }[c]));

  const html = `<body style="background:#12141a;color:#f08f8f;font:13px monospace;padding:16px;white-space:pre-wrap">`
    + `<b>Something went wrong</b>\n\n${esc(message)}\n\nLog file: ${esc(logFile || app.getPath('logs'))}</body>`;

  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  win.show();
}

function createPopup() {
  win = new BrowserWindow({
    width: 440,
    height: 620,
    minWidth: 320,
    minHeight: 360,
    show: false,
    alwaysOnTop: true,
    frame: true,
    focusable: true,
    resizable: true,
    title: 'Microsoft Authenticator',
    backgroundColor: '#12141a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: [],
    },
  });

  // Keep the existing window setting unchanged.
  win.setContentProtection(true);
  win.setAlwaysOnTop(true, 'screen-saver');

  if (IS_MAC) {
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
    });
  }

  const reveal = () => {
    if (!win || win.isDestroyed() || win.isVisible()) return;
    if (LAUNCHED_AT_LOGIN) return;
    win.show();
    win.focus();
  };

  win.once('ready-to-show', reveal);
  setTimeout(reveal, 4000);

  let failures = 0;

  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    failures += 1;
    log(`Load failed (${code} ${desc}) for ${url}, attempt ${failures}`);

    if (failures >= 10) {
      showError(`The app page could not be loaded from ${url} (${desc}).`);
      return;
    }

    setTimeout(() => win && !win.isDestroyed() && win.loadURL(URL), 1000);
  });

  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') {
      win.webContents.toggleDevTools({ mode: 'detach' });
    }
  });

  win.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level === 'warning') {
      log(`[popup ${e.level}] ${e.message}`);
    }
  });

  win.webContents.on('render-process-gone', (_e, d) => {
    log('Popup renderer crashed:', d.reason);
    showError(`The window crashed (${d.reason}). Press Cmd/Ctrl+R to reload.`);
  });

  win.webContents.on('preload-error', (_e, p, err) => log('Preload error in', p, err));

  win.on('closed', () => {
    win = null;
  });

  win.loadURL(URL);
}

// Global keyboard shortcuts.
const SHORTCUTS = {
  'CommandOrControl+Shift+H': () => toggle(),
  'CommandOrControl+Alt+M': () => win?.minimize(),
  'CommandOrControl+Alt+Q': () => app.quit(),

  // Bring popup to front (changed from P to O).
  'CommandOrControl+Alt+O': () => bringToFront(),

  // Capture screen, extract text and send it to Ask AI.
  'CommandOrControl+Alt+Return': () => sendShortcut('screen-question'),

  'CommandOrControl+Alt+1': () => sendShortcut('mic'),
  'CommandOrControl+Alt+2': () => sendShortcut('speaker'),
  'CommandOrControl+Alt+3': () => sendShortcut('ss'),
  'CommandOrControl+Shift+L': () => sendShortcut('system-listen'),

  // Move window.
  'CommandOrControl+Alt+Up': () => moveWindow(0, -40),
  'CommandOrControl+Alt+Down': () => moveWindow(0, 40),
  'CommandOrControl+Alt+Left': () => moveWindow(-40, 0),
  'CommandOrControl+Alt+Right': () => moveWindow(40, 0),

  // Resize window.
  'CommandOrControl+Alt+Equal': () => resizeWindow(80, 60),
  'CommandOrControl+Alt+Minus': () => resizeWindow(-80, -60),

  // NEW: Physical BrowserWindow resize shortcuts.
'CommandOrControl+Alt+Shift+Up': () => resizeWindow(80, 60),
'CommandOrControl+Alt+Shift+Down': () => resizeWindow(-80, -60),
'CommandOrControl+Alt+0': () => resetWindowSize(),
};

function moveWindow(dx, dy) {
  if (!win || win.isDestroyed()) return;

  const bounds = win.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;

  bounds.x = Math.max(area.x, Math.min(bounds.x + dx, area.x + area.width - bounds.width));
  bounds.y = Math.max(area.y, Math.min(bounds.y + dy, area.y + area.height - bounds.height));

  win.setBounds(bounds);
}

function resizeWindow(dw, dh) {
  if (!win || win.isDestroyed()) return;

  const bounds = win.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;

  bounds.width = Math.max(320, Math.min(bounds.width + dw, area.width));
  bounds.height = Math.max(360, Math.min(bounds.height + dh, area.height));

  bounds.x = Math.min(bounds.x, area.x + area.width - bounds.width);
  bounds.y = Math.min(bounds.y, area.y + area.height - bounds.height);

  win.setBounds(bounds);
}

function resetWindowSize() {
  if (!win || win.isDestroyed()) return;

  const bounds = win.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;

  const width = Math.min(440, area.width);
  const height = Math.min(620, area.height);

  bounds.width = width;
  bounds.height = height;

  bounds.x = Math.max(
    area.x,
    Math.min(bounds.x, area.x + area.width - width)
  );

  bounds.y = Math.max(
    area.y,
    Math.min(bounds.y, area.y + area.height - height)
  );

  win.setBounds(bounds);
}

function sendShortcut(action) {
  if (!win) createPopup();

  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.showInactive();

  win.webContents.send('shortcut', action);
}

function registerShortcuts() {
  for (const [keys, fn] of Object.entries(SHORTCUTS)) {
    const registered = globalShortcut.register(keys, () => {
      log(`[SHORTCUT TRIGGERED] ${keys}`);
      fn();
    });

    log(`[SHORTCUT REGISTER] ${keys}: ${registered ? 'SUCCESS' : 'FAILED'}`);
  }
}

function bringToFront() {
  if (!win || win.isDestroyed()) {
    createPopup();
  }

  if (!win || win.isDestroyed()) return;

  if (win.isMinimized()) {
    win.restore();
  }

  win.setAlwaysOnTop(true, 'screen-saver');

  if (IS_MAC) {
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
    });
  }

  win.show();
  win.focus();
}

function toggle() {
  if (!win) return createPopup();

  if (win.isMinimized()) {
    win.restore();
    win.focus();
    return;
  }

  if (win.isVisible() && win.isFocused()) return win.hide();

  win.show();
  win.focus();
}

if (!app.requestSingleInstanceLock()) {
  console.log('The popup is already running from an earlier start. Close it (or quit Electron) and run again to load new code.');
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return createPopup();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.whenReady().then(async () => {
    if (IS_MAC && app.isPackaged) {
      app.setLoginItemSettings({
        openAtLogin: true,
        openAsHidden: true,
      });
    }

    log(`Starting ${app.getName()} ${app.getVersion()} (packaged: ${app.isPackaged})`);

    let startupError = null;

    if (EMBEDDED) {
      try {
        const { startServer } = require('../server/app');
        const staticDir = path.join(__dirname, '..', 'dist');

        const port = await startServer({ port: 47831, staticDir })
          .catch(() => startServer({ port: 0, staticDir }));

        URL = `http://127.0.0.1:${port}`;
        log('Built-in server on', URL);
      } catch (err) {
        startupError = err;
        log('Built-in server failed to start:', err);
      }
    }

    try {
      setupMediaPermissions();
    } catch (err) {
      log('Permission setup failed:', err);
    }

    createPopup();

    if (startupError) {
      showError(`The built-in server failed to start:\n${startupError.stack || startupError.message}`);
    }

    registerShortcuts();

    app.on('activate', () => {
      if (!win) createPopup();
    });
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    ocrWorker?.terminate();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
