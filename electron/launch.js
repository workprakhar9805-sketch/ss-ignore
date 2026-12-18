// Starts the Electron popup.
//
// macOS: first tries to open Electron.app as its own app (via `open`), so macOS asks for
// Microphone / Screen & System Audio Recording permission for "Electron" itself. If macOS
// refuses to open it that way, it falls back to starting Electron directly from this
// terminal (then the permissions belong to Terminal instead).
// Force the direct mode with POPUP_LAUNCH=direct in .env.
const path = require('path');
const fs = require('fs');
const { spawn, execFileSync } = require('child_process');

const projectDir = path.join(__dirname, '..');
require('dotenv').config({ path: path.join(projectDir, '.env') });

const port = process.env.PORT || 5000;
const url = process.env.POPUP_URL
  || (process.env.SERVE_CLIENT ? `http://127.0.0.1:${port}` : 'http://127.0.0.1:5173');
const args = [projectDir, `--popup-url=${url}`];
const electronBin = require('electron'); // path to the Electron executable

function startDirect() {
  const child = spawn(electronBin, args, { stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code ?? 0));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill());
}

function startAsMacApp() {
  const appPath = path.resolve(path.dirname(electronBin), '..', '..'); // .../Electron.app
  // Files under ~/Downloads can carry a quarantine flag that blocks launching. Clear it (harmless if absent).
  try { execFileSync('xattr', ['-cr', appPath], { stdio: 'ignore' }); } catch {}

  const log = path.join(projectDir, 'electron.log');
  fs.writeFileSync(log, '');
  const started = Date.now();
  const child = spawn('open', ['-W', '-n', '-a', appPath, '--stdout', log, '--stderr', log, '--args', ...args], {
    stdio: ['ignore', 'inherit', 'pipe'],
  });
  let openErr = '';
  child.stderr.on('data', (d) => { openErr += d; });

  // Show the popup's logs in this terminal.
  let pos = 0;
  const timer = setInterval(() => {
    try {
      const size = fs.statSync(log).size;
      if (size > pos) {
        const fd = fs.openSync(log, 'r');
        const buf = Buffer.alloc(size - pos);
        fs.readSync(fd, buf, 0, buf.length, pos);
        fs.closeSync(fd);
        pos = size;
        process.stdout.write(buf);
      }
    } catch {}
  }, 500);

  const quit = () => {
    try { execFileSync('pkill', ['-f', path.join(appPath, 'Contents', 'MacOS', 'Electron')]); } catch {}
  };
  const onSignal = () => { quit(); process.exit(0); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  child.on('exit', (code) => {
    clearInterval(timer);
    // `open` failed right away: macOS wouldn't launch the app this way. Fall back.
    if (code !== 0 && Date.now() - started < 15000) {
      console.log(`macOS could not open Electron.app as its own app (${openErr.split('\n')[0].slice(0, 120)}...).`);
      console.log('Starting the popup directly from this terminal instead.');
      console.log('Permissions will then be asked for your terminal app (Terminal / iTerm / VS Code).');
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      return startDirect();
    }
    process.exit(code ?? 0);
  });
}

if (process.platform === 'darwin' && process.env.POPUP_LAUNCH !== 'direct') startAsMacApp();
else startDirect();
