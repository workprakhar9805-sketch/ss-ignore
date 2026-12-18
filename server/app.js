// The API (Express + optional MongoDB). Used two ways:
//  - `npm run dev`: started by server/index.js as its own process
//  - the packaged app (.dmg / .exe): started inside Electron by electron/main.js
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const Note = require('./models/Note');

const DEFAULT_MODEL = 'gpt-4o-mini-transcribe';

// The OpenAI key comes from the popup's Settings (sent as a header) or from .env.
const keyFrom = (req) => String(req.get('x-openai-key') || process.env.OPENAI_API_KEY || '').trim();
const model = () => String(process.env.TRANSCRIBE_MODEL || DEFAULT_MODEL).trim();

async function checkKey(key) {
  if (!key) return { ok: false, message: 'No OpenAI key set. Open ⚙ Settings and paste your key.' };
  try {
    const r = await fetch(`https://api.openai.com/v1/models/${model()}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (r.ok) return { ok: true, message: `Key OK (…${key.slice(-4)}), model ${model()}` };
    const d = await r.json().catch(() => ({}));
    return { ok: false, message: `OpenAI ${r.status}: ${d.error?.message || r.statusText}` };
  } catch (err) {
    return { ok: false, message: `Could not reach OpenAI: ${err.cause?.code || err.message}` };
  }
}

function createApp({ staticDir } = {}) {
  const app = express();
  app.use(cors());
  app.use(express.json());

  // If MongoDB isn't running, notes are kept in memory so the app still works.
  const memory = [];
  const dbUp = () => mongoose.connection.readyState === 1;

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, db: dbUp() ? 'connected' : 'memory' });
  });

  app.get('/api/notes', async (_req, res, next) => {
    try {
      if (!dbUp()) return res.json(memory);
      res.json(await Note.find().sort({ createdAt: -1 }).limit(100));
    } catch (err) { next(err); }
  });

  app.post('/api/notes', async (req, res, next) => {
    try {
      const text = (req.body.text || '').trim();
      if (!text) return res.status(400).json({ error: 'text is required' });
      if (!dbUp()) {
        const note = { _id: crypto.randomUUID(), text, createdAt: new Date() };
        memory.unshift(note);
        return res.status(201).json(note);
      }
      res.status(201).json(await Note.create({ text }));
    } catch (err) { next(err); }
  });

  app.delete('/api/notes/:id', async (req, res, next) => {
    try {
      if (!dbUp()) {
        const i = memory.findIndex((n) => n._id === req.params.id);
        if (i !== -1) memory.splice(i, 1);
        return res.status(204).end();
      }
      await Note.findByIdAndDelete(req.params.id);
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // AI mock interviewer (Gemini): the AI asks, the user answers.
  app.use('/api/interview', require('./interview'));

  app.get('/api/key-check', async (req, res) => {
    const result = await checkKey(keyFrom(req));
    console.log(`[transcribe] key check: ${result.message}`);
    res.json(result);
  });

  // Speech to text: the popup sends short audio clips (webm) and gets text back.
  let clipNo = 0;
  app.post('/api/transcribe', express.raw({ type: 'audio/*', limit: '25mb' }), async (req, res) => {
    const n = ++clipNo;
    const size = req.body?.length || 0;
    const fail = (status, msg) => {
      console.error(`[transcribe #${n}] FAILED: ${msg}`);
      res.status(status).json({ error: msg });
    };
    try {
      const key = keyFrom(req);
      if (!key) return fail(400, 'No OpenAI key set. Open ⚙ Settings and paste your key.');
      if (!size) return fail(400, 'Empty audio clip received');

      const form = new FormData();
      form.append('file', new Blob([req.body], { type: 'audio/webm' }), 'clip.webm');
      form.append('model', model());
      if (req.query.lang) form.append('language', String(req.query.lang));

      const t0 = Date.now();
      const r = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
        body: form,
      });
      const raw = await r.text();
      let data = {};
      try { data = JSON.parse(raw); } catch { /* non-JSON error page */ }
      if (!r.ok) {
        return fail(r.status, `OpenAI ${r.status}: ${data.error?.message || raw.slice(0, 200) || r.statusText}`);
      }
      const text = (data.text || '').trim();
      const words = text ? text.split(/\s+/).length : 0;
      console.log(`[transcribe #${n}] ${(size / 1024).toFixed(0)} KB -> ${words} words in ${Date.now() - t0} ms${words ? `: "${text.slice(0, 80)}"` : ' (no speech found)'}`);
      res.json({ text, words });
    } catch (err) {
      fail(500, `Could not reach OpenAI: ${err.cause?.code || err.message}`);
    }
  });

  // Serve the built React app (production / packaged app).
  if (staticDir) {
    // Cross-origin isolation lets the offline speech model use several CPU threads.
    app.use((_req, res, next) => {
      res.set('Cross-Origin-Opener-Policy', 'same-origin');
      res.set('Cross-Origin-Embedder-Policy', 'credentialless');
      next();
    });
    app.use(express.static(staticDir));
    app.get('*', (_req, res) => res.sendFile(path.join(staticDir, 'index.html')));
  }

  app.use((err, _req, res, _next) => {
    console.error(err);
    res.status(500).json({ error: err.message });
  });

  return app;
}

// Starts the API. port 0 = pick any free port. Resolves to the port actually used.
function startServer({ port = 5000, staticDir, mongoUri } = {}) {
  const uri = mongoUri || process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/ss_popup';
  mongoose.set('bufferCommands', false);
  if (!startServer.connecting) startServer.connecting = mongoose
    .connect(uri, { serverSelectionTimeoutMS: 7000 })
    .then(() => console.log('MongoDB connected:', uri))
    .catch((err) => console.warn('MongoDB not available, using in-memory notes:', err.message));

  const app = createApp({ staticDir });
  return new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1', () => {
      const actual = server.address().port;
      console.log(`API listening on http://127.0.0.1:${actual}`);
      resolve(actual);
    });
    server.on('error', reject);
  });
}

module.exports = { startServer, checkKey };
