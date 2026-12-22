# MERN screenshot-hidden popup

Running this project opens a small always-on-top **popup window** that doesn't show up in screenshots or screen recordings on your machine. The popup has three buttons (🎤 Mic, 🔊 Speaker, 📸 SS) and one text box where everything they capture appears. Express + MongoDB run behind it (the notes API is still there but no longer shown in the UI).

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
Prerequisites: **Node 22.12 or newer** (Electron 45 won't install on Node 20; you'll see `ERR_REQUIRE_ESM`). Check with `node -v`. With nvm: `nvm install 22 && nvm use`. After upgrading, delete `node_modules` and run `npm install` again. MongoDB (local or an Atlas URI) is optional: without it, notes are kept in memory until you stop the server.

```bash
npm install
cp .env.example .env      # edit MONGO_URI if needed
npm run dev               # API 127.0.0.1:5000 + Vite 127.0.0.1:5173 + the popup
```

Production-style run (builds React, Express serves it, one port):
```bash
npm start
```

Shortcuts:
- **Ctrl/Cmd + Shift + H** shows, restores, or hides the popup.
- **F12** inside the popup opens DevTools. If the window looks empty, check the Console there.

## Testing it
1. Run `npm run dev`. The popup opens. Its badge says "Hidden from screenshots" on Windows and macOS.
2. Take a screenshot (Win+Shift+S / PrintScreen, or Cmd+Shift+4 on macOS).
3. The popup area shows up as black or empty, or what's behind it.

## The key code
```js
// electron/main.js
const win = new BrowserWindow({ width: 420, height: 520, alwaysOnTop: true, ... });
win.setContentProtection(true);
win.loadURL('http://127.0.0.1:5173');
```

## Voice: Mic and Speaker buttons (speech to text)
- **🎤 Mic** transcribes what you say.
- **🔊 Speaker** transcribes what your computer plays (system audio), for example ChatGPT's voice reply.

Audio is cut into 5-second clips and sent to `/api/transcribe`. The server forwards each clip to OpenAI's transcription API, and the text appears in the popup. You can save the transcript as a note, copy it, or clear it.

Setup: add `OPENAI_API_KEY=sk-...` to `.env` (optional: `TRANSCRIBE_MODEL`, default `gpt-4o-mini-transcribe`).

Platform notes:
- **Windows:** both buttons work without extra setup. Windows asks for microphone access the first time.
- **macOS 14.2+:** the popup runs as its own app called **Electron**. Allow "Electron" under Microphone, and under **Screen & System Audio Recording** (System Settings > Privacy & Security). Then quit the popup (Cmd+Q) and run `npm run dev` again. The popup opens the right Settings page for you when a permission is missing. Its logs also go to `electron.log`. If macOS refuses to open Electron.app that way, the popup starts directly from your terminal instead, and the permissions above are for your terminal app (Terminal / iTerm / VS Code) rather than "Electron". To always use that mode, add `POPUP_LAUNCH=direct` to `.env`.
- **macOS 13 or older:** system audio needs a virtual device such as BlackHole.

## 📸 SS button (screen to text)
Takes a screenshot of the screen the popup is on and reads all the text on it with OCR (Tesseract, English). Runs **offline**; nothing is uploaded. The popup is hidden from capture, so it never appears in its own screenshot.

- **macOS:** allow **"Electron"** under Screen & System Audio Recording (System Settings > Privacy & Security), then restart the popup.
- First SS takes a few seconds while the OCR engine loads; later ones are faster.

## Changing the API port
Set `PORT=` in `.env` (e.g. `PORT=11000`). The Vite proxy, the popup and the server all read it, so nothing else needs editing.

## Speaker on macOS: level meter and BlackHole fallback
While Mic or Speaker is on, a **level meter** shows whether sound is arriving ("hearing audio" / "silent Ns"). Silent clips are not sent to OpenAI.

If Speaker stays **silent** with "System audio (built-in)", macOS isn't handing system audio to the popup. Why: on macOS 14.2+ Electron captures system audio with a Core Audio tap, which macOS only allows for the app that *launched* it. When the popup is started from Terminal or VS Code, that app is Terminal/VS Code, which isn't set up for audio capture, so the tap delivers silence. BlackHole avoids this completely. Use the free **BlackHole** virtual audio device instead:

1. Install it: `brew install blackhole-2ch` (or download from https://existential.audio/blackhole/), then restart the Mac.
2. Open **Audio MIDI Setup** (Spotlight), click **+** > **Create Multi-Output Device**, and tick **your speakers/headphones** and **BlackHole 2ch**. Tick "Drift Correction" for BlackHole.
3. In System Settings > Sound > Output, choose that **Multi-Output Device**. You still hear sound, and BlackHole gets a copy.
4. In the popup, under **Speaker listens to**, choose **BlackHole 2ch**, then press Speaker.

(Volume keys don't work on a Multi-Output Device; set volume on the speakers in Audio MIDI Setup, or switch output back when done.)

## SS text cleanup
SS keeps only lines the OCR is confident about (confidence ≥ 60) and that contain real words, so icons and images don't turn into junk text.

## Troubleshooting Mic/Speaker text
The meter line shows what's happening: `sending 40 KB…`, `got 12 words`, `no speech in last clip`, `silent clip skipped`, or `error` (the red message below the text box has the details).
The terminal shows the same thing from the server side:
- `[transcribe] OpenAI key OK (…abcd)` at startup = key is fine.
- `[transcribe] OpenAI key check FAILED (401)` = wrong key. `(429)` = no credit / rate limit.
- `[transcribe #3] 42 KB -> 12 words` = working.
- `[transcribe #3] FAILED: …` = the exact OpenAI error.

## Make a real app (.dmg for Mac, .exe for Windows)
The packaged app has the API built in. The target computer needs **no Node, npm, Terminal or .env**: install, double-click, done. MongoDB stays optional (notes fall back to memory). The OpenAI key is pasted in the popup's **⚙ Settings** and saved on that computer only.

Build (on your Mac, inside the project folder):
```
npm install
npm run dist:mac      # -> release/SS-Popup-<version>-arm64.dmg (Apple chip) and -x64.dmg (Intel)
npm run dist:win      # -> release/SS-Popup-Setup-<version>.exe (best run on a Windows PC; on a Mac it may ask for Wine)
```

Install on a Mac:
1. Open the `.dmg` that matches the Mac (Apple menu > About This Mac: "Apple M…" = arm64, "Intel" = x64) and drag **SS Popup** into Applications.
2. First open: the app isn't signed by Apple, so macOS blocks it once. Either right-click the app > **Open** > Open, or System Settings > Privacy & Security > **Open Anyway**. Or in Terminal: `xattr -cr "/Applications/SS Popup.app"`.
3. When asked, allow **SS Popup** for Microphone and **Screen & System Audio Recording**, then quit (Cmd+Q) and reopen.
4. Paste your OpenAI key in ⚙ Settings. From then on it opens by double-click like any app.

Because the app is its own signed (ad-hoc) bundle, the built-in **System audio** option works here, unlike when running from Terminal/VS Code. After you rebuild and reinstall, macOS may ask for permissions again; if a toggle is on but nothing works, turn it off and on.

Install on Windows: run `SS-Popup-Setup-<version>.exe`. If SmartScreen warns, click **More info > Run anyway**.

`npm run dev` still works exactly as before for development.

## Free offline speech to text (default)
Mic and Speaker use **Whisper running on your computer** (via transformers.js). No key, no cost, nothing is uploaded.
- First press of Mic/Speaker downloads the model once (~80 MB for Base) from huggingface.co; the meter shows `downloading speech model 45%`. After that it works offline.
- ⚙ Settings: pick **Tiny** (fastest), **Base** (default) or **Small** (most accurate, slower), and optionally a language code (`en`, `hi`, …; blank = auto-detect).
- OpenAI is still available as an optional engine in ⚙ Settings (needs a key with credits).

## Keyboard shortcuts (work from any app)
| Mac | Windows | Action |
|---|---|---|
| ⌥⌘1 | Ctrl+Alt+1 | Mic on/off |
| ⌥⌘2 | Ctrl+Alt+2 | Speaker on/off |
| ⌥⌘3 | Ctrl+Alt+3 | SS (screen to text) |
| ⇧⌘H | Ctrl+Shift+H | Show / hide the popup |
| ⌥⌘M | Ctrl+Alt+M | Minimize |
| ⌥⌘Q | Ctrl+Alt+Q | Close the app |

They're also listed in ⚙ Settings. While the app runs it owns these keys, so another app that uses the same combo won't get it.

## 🎯 Mock interview (AI interviewer)
The **Mock interview** tab turns the app into a practice interviewer:
1. Pick a topic (DSA, System design, Node.js, CS theory, HR, or custom) and a difficulty, then **Start interview**.
2. The AI asks one question at a time (optionally read aloud).
3. Answer with **🎤 Speak** (offline Whisper) or by typing, then **Send answer** (Cmd/Ctrl+Enter).
4. You get feedback, a score out of 10 and a model answer, then the next question. **End & summary** gives an overall score, strengths and what to work on.

Setup: get a free Gemini API key at https://aistudio.google.com and paste it in ⚙ Settings (saved only on this computer). Leave **Gemini model** on **Auto**: free quotas differ per model (`limit: 0` means that model has no free quota for your key), so the app lists the models your key can use and tries Flash-Lite, then Flash, then Gemma until one answers. Optional backup: a free **Groq** key (https://console.groq.com) is used if every Gemini model is out of quota. Only your own answers and the interviewer's questions are sent to Gemini.

Note: the window is now a normal window, visible in screenshots and screen sharing.

## 💬 Ask AI
Ask your own question by typing or with **🎤 Speak**, for example "What is Node.js?", and get an explanation with bullet points and code examples (with Copy buttons). You can turn on 🔈 to have answers read aloud. With "Send automatically when I stop talking" on, a spoken question is sent about 2.5 s after you stop. Follow-up questions keep the context. It uses the same Gemini (Auto model) and Groq keys as Mock interview. Only what you type or say into this tab's mic is sent; Speaker and SS text are never sent to the AI.

## Saved history
- Switching tabs never clears anything; all tabs stay loaded.
- **Ask AI** chats are saved to a file (macOS: `~/Library/Application Support/SS Popup/data/ask-history.json`). Use **🕘 History** to reopen or delete a past chat, and **＋ New chat** to start fresh.
- The Transcript text and the current Mock interview session are also kept after you restart the app.

## Ask AI: answer style and live answers
- Answers now **stream in live**, word by word, instead of all at once after a few seconds. **■ Stop** ends an answer early (and stops using tokens).
- **✏️ Style** sets how answers are framed: presets **Short**, **Interview-style**, **Detailed**, or write your own (e.g. "3 bullets, simple English, Java code only"). **Max length** caps the answer size (shorter = fewer tokens and faster).
