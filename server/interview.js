// AI mock interviewer (Gemini). The AI asks the questions; the user answers.
// Only the user's own answers (typed or spoken via Mic) and the AI's own questions are sent.
const express = require('express');

const API = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_MODEL = 'gemini-2.5-flash';

const TOPICS = {
  dsa: 'data structures and algorithms (arrays, strings, hashing, trees, graphs, DP, complexity)',
  'system-design': 'system design (scalability, databases, caching, queues, APIs, trade-offs)',
  node: 'Node.js and backend JavaScript (event loop, async, streams, Express, performance)',
  theory: 'CS fundamentals (OS, DBMS, computer networks, OOP)',
  hr: 'behavioural / HR interview questions',
};

const QUESTION_SCHEMA = {
  type: 'OBJECT',
  properties: {
    feedback: { type: 'STRING', description: 'Feedback on the candidate\'s last answer. Empty for the first question.' },
    score: { type: 'INTEGER', description: 'Score 0-10 for the last answer. 0 for the first question.' },
    modelAnswer: { type: 'STRING', description: 'A short ideal answer to the PREVIOUS question, shown after the candidate answered. Empty for the first question.' },
    question: { type: 'STRING', description: 'The next interview question.' },
  },
  required: ['feedback', 'score', 'modelAnswer', 'question'],
};

const SUMMARY_SCHEMA = {
  type: 'OBJECT',
  properties: {
    overall: { type: 'INTEGER', description: 'Overall score 0-10' },
    summary: { type: 'STRING' },
    strengths: { type: 'ARRAY', items: { type: 'STRING' } },
    improve: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['overall', 'summary', 'strengths', 'improve'],
};

function systemPrompt({ topic, custom, difficulty }) {
  const area = topic === 'custom' ? (custom || 'general software engineering') : (TOPICS[topic] || TOPICS.dsa);
  return [
    'You are a friendly but rigorous technical interviewer running a mock interview to help a student practise.',
    `Topic: ${area}. Difficulty: ${difficulty || 'medium'}.`,
    'Ask exactly ONE question at a time. Keep questions short enough to read aloud (1-3 sentences).',
    'Do not repeat a question already asked. Vary sub-topics. Increase depth when the candidate does well.',
    'After each candidate answer: give concise, specific feedback (what was right, what was missing, 2-4 sentences),',
    'a score from 0 to 10, a brief model answer to that question, then the next question.',
    'Be encouraging. Answers may come from speech-to-text, so ignore small transcription errors.',
  ].join(' ');
}

function toContents(history) {
  return (history || []).slice(-40).map((h) => ({
    role: h.role === 'interviewer' ? 'model' : 'user',
    parts: [{ text: String(h.text || '').slice(0, 6000) }],
  }));
}

async function callGemini({ key, model, system, contents, schema }) {
  const r = await fetch(`${API}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents,
      generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.7 },
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(`Gemini ${r.status}: ${data.error?.message || r.statusText}`);
    err.status = r.status;
    throw err;
  }
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Gemini returned an unexpected reply. Try again.');
  }
}

// If the chosen model name is retired, fall back to the newest available "flash" model.
async function pickModel(key) {
  const r = await fetch(`${API}/models?pageSize=200`, { headers: { 'x-goog-api-key': key } });
  const data = await r.json().catch(() => ({}));
  const names = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((n) => /flash/.test(n) && !/(lite|image|tts|live|exp|preview|audio)/.test(n))
    .sort()
    .reverse();
  return names[0];
}

async function ask(req, schema, system, contents) {
  const key = String(req.get('x-gemini-key') || process.env.GEMINI_API_KEY || '').trim();
  if (!key) {
    const e = new Error('No Gemini key. Get a free one at aistudio.google.com and paste it in ⚙ Settings.');
    e.status = 400;
    throw e;
  }
  const model = String(req.get('x-gemini-model') || DEFAULT_MODEL).trim();
  try {
    return await callGemini({ key, model, system, contents, schema });
  } catch (err) {
    if (err.status !== 404) throw err;
    const fallback = await pickModel(key);
    if (!fallback) throw err;
    console.warn(`[interview] model ${model} not found, using ${fallback}`);
    return callGemini({ key, model: fallback, system, contents, schema });
  }
}

const router = express.Router();
router.use(express.json({ limit: '1mb' }));

// Next turn: { topic, custom, difficulty, history: [{ role: 'interviewer'|'candidate', text }] }
router.post('/turn', async (req, res) => {
  try {
    const { history = [] } = req.body || {};
    const contents = toContents(history);
    if (!contents.length) contents.push({ role: 'user', parts: [{ text: 'Start the interview with the first question.' }] });
    const out = await ask(req, QUESTION_SCHEMA, systemPrompt(req.body || {}), contents);
    res.json(out);
  } catch (err) {
    console.error('[interview]', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post('/summary', async (req, res) => {
  try {
    const { history = [] } = req.body || {};
    const contents = toContents(history);
    contents.push({ role: 'user', parts: [{ text: 'The interview is over. Summarise my performance across all answers.' }] });
    const out = await ask(req, SUMMARY_SCHEMA, systemPrompt(req.body || {}), contents);
    res.json(out);
  } catch (err) {
    console.error('[interview]', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.get('/check', async (req, res) => {
  try {
    const out = await ask(req, { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
      'Reply with {"ok": true}.', [{ role: 'user', parts: [{ text: 'ping' }] }]);
    res.json({ ok: Boolean(out.ok), message: 'Gemini key works.' });
  } catch (err) {
    res.json({ ok: false, message: err.message });
  }
});

module.exports = router;
