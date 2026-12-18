# MERN screenshot-hidden popup

Running this project opens a small always-on-top **popup window** that doesn't show up in screenshots or screen recordings on your machine. Inside the popup is a React notes app backed by Express and MongoDB.

A web page in a normal browser **cannot** hide itself from screenshots. So the React UI runs inside an Electron window that calls `win.setContentProtection(true)`:

| OS | What it does | Result |
|---|---|---|
| Windows 10 2004+ / 11 | `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` | The window doesn't appear in PrintScreen, Snipping Tool, OBS, etc. |
| macOS | `NSWindow.sharingType = .none` | Hidden from screencapture and most recorders (newer macOS versions handle this differently with ScreenCaptureKit, so test on yours) |
| Linux | not supported | The window **is** visible in screenshots |

What it can't stop: a phone camera pointed at the screen, capture tools that run at the driver level, and remote-desktop or virtual-machine screenshots taken from outside.

## Stack
- **M**ongoDB + Mongoose: `server/models/Note.js`
- **E**xpress API: `server/index.js` (`/api/health`, `/api/notes` GET/POST, `/api/notes/:id` DELETE)
- **R**eact (Vite): `client/src/App.jsx`
- **N**ode, plus **Electron** for the protected popup: `electron/main.js`

## Run it
Prerequisites: Node 18+ and MongoDB running locally (or an Atlas URI).

```bash
npm install
cp .env.example .env      # edit MONGO_URI if needed
npm run dev               # API :5000 + Vite :5173 + the popup
```

Production-style run (builds React, Express serves it, one port):
```bash
npm start
```

Shortcut: **Ctrl/Cmd + Shift + H** shows and hides the popup.

## Testing it
1. Run `npm run dev`. The popup opens. Its badge says "Hidden from screenshots" on Windows and macOS.
2. Take a screenshot (Win+Shift+S / PrintScreen, or Cmd+Shift+4 on macOS).
3. The popup area shows up as black or empty, or what's behind it.

## The key code
```js
// electron/main.js
const win = new BrowserWindow({ width: 420, height: 520, alwaysOnTop: true, ... });
win.setContentProtection(true);
win.loadURL('http://localhost:5173');
```
