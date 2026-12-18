require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const Note = require('./models/Note');

const PORT = process.env.PORT || 5000;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/ss_popup';

const app = express();
app.use(cors());
app.use(express.json());

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, db: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected' });
});

app.get('/api/notes', async (_req, res, next) => {
  try {
    res.json(await Note.find().sort({ createdAt: -1 }).limit(100));
  } catch (err) { next(err); }
});

app.post('/api/notes', async (req, res, next) => {
  try {
    const text = (req.body.text || '').trim();
    if (!text) return res.status(400).json({ error: 'text is required' });
    res.status(201).json(await Note.create({ text }));
  } catch (err) { next(err); }
});

app.delete('/api/notes/:id', async (req, res, next) => {
  try {
    await Note.findByIdAndDelete(req.params.id);
    res.status(204).end();
  } catch (err) { next(err); }
});

// Production: serve the built React app from the same port.
if (process.env.SERVE_CLIENT) {
  const dist = path.join(__dirname, '..', 'dist');
  app.use(express.static(dist));
  app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: err.message });
});

mongoose
  .connect(MONGO_URI, { serverSelectionTimeoutMS: 7000 })
  .then(() => console.log('MongoDB connected:', MONGO_URI))
  .catch((err) => console.error('MongoDB connection failed:', err.message));

app.listen(PORT, () => console.log(`API listening on http://localhost:${PORT}`));
