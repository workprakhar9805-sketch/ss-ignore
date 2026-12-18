// Dev / `npm start` entry point. The packaged app starts the API from electron/main.js instead.
require('dotenv').config();
const path = require('path');
const { startServer, checkKey } = require('./app');

startServer({
  port: Number(process.env.PORT) || 5000,
  staticDir: process.env.SERVE_CLIENT ? path.join(__dirname, '..', 'dist') : undefined,
});

// If a key is in .env, check it once so problems show up in the terminal right away.
if (process.env.OPENAI_API_KEY) {
  checkKey(process.env.OPENAI_API_KEY.trim()).then((r) =>
    (r.ok ? console.log : console.error)(`[transcribe] .env key: ${r.message}`));
} else {
  console.log('[transcribe] No OPENAI_API_KEY in .env. The key from the popup\'s ⚙ Settings will be used.');
}
