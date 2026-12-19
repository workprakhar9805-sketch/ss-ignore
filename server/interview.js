// AI mock interviewer (Gemini). The AI asks the questions; the user answers.
// Only the user's own answers (typed or spoken via Mic) and the AI's own questions are sent.
const express = require('express');

const API = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_MODEL = 'gemini-2.5-flash-lite';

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

// ---------- Model calling with automatic fallback ----------
// Free-tier availability differs per model and changes over time ("limit: 0" = no free quota
// for that model). So in Auto mode we list the models this key can use and try them in order
// until one answers. Models that report "limit: 0" are skipped for the rest of the session.

const noQuota = new Set();      // models with zero free quota for this key
let lastWorking = null;         // remember the model that worked last time
let modelCache = { key: '', at: 0, names: [] };

const versionOf = (n) => (n.match(/(\d+(?:\.\d+)?)/) || [0, '0'])[1].split('.').map(Number);
const newerFirst = (a, b) => {
  const va = versionOf(a); const vb = versionOf(b);
  for (let i = 0; i < 2; i++) if ((vb[i] || 0) !== (va[i] || 0)) return (vb[i] || 0) - (va[i] || 0);
  return a.localeCompare(b);
};

async function listModels(key) {
  if (modelCache.key === key && Date.now() - modelCache.at < 10 * 60 * 1000) return modelCache.names;
  const r = await fetch(`${API}/models?pageSize=1000`, { headers: { 'x-goog-api-key': key } });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(`Gemini ${r.status}: ${data.error?.message || r.statusText}`);
    e.status = r.status;
    throw e;
  }
  const names = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((n) => !/(image|tts|live|audio|embedding|vision|omni|robotics|computer-use|native)/.test(n));
  modelCache = { key, at: Date.now(), names };
  return names;
}

// Order for Auto: Flash-Lite (most generous free quota), then Flash, then Gemma (free, open models).
async function candidates(key, chosen) {
  const all = await listModels(key).catch(() => []);
  const lite = all.filter((n) => /flash-lite/.test(n)).sort(newerFirst);
  const flash = all.filter((n) => /flash/.test(n) && !/lite/.test(n)).sort(newerFirst);
  const gemma = all.filter((n) => /^gemma/.test(n)).sort(newerFirst);
  const order = [chosen && chosen !== 'auto' ? chosen : null, lastWorking, ...lite, ...flash, ...gemma]
    .filter(Boolean)
    .filter((n, i, arr) => arr.indexOf(n) === i && !noQuota.has(n));
  if (!order.length) order.push(DEFAULT_MODEL);
  return order.slice(0, 8);
}

function parseJson(text) {
  const clean = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try {
    return JSON.parse(clean);
  } catch {
    const m = clean.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new Error('The AI returned an unexpected reply. Try again.');
  }
}

async function callGemini({ key, model, system, contents, schema }) {
  // Gemma models don't support system instructions or JSON mode: put both in the prompt instead.
  const gemma = /^gemma/.test(model);
  const body = gemma
    ? {
      contents: [
        { role: 'user', parts: [{ text: `${system}\n\nReply ONLY with JSON matching this schema: ${JSON.stringify(schema)}` }] },
        { role: 'model', parts: [{ text: 'Understood.' }] },
        ...contents,
      ],
      generationConfig: { temperature: 0.7 },
    }
    : {
      systemInstruction: { parts: [{ text: system }] },
      contents,
      generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.7 },
    };
  const r = await fetch(`${API}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = data.error?.message || r.statusText;
    const err = new Error(`Gemini ${r.status} (${model}): ${msg.split('\n')[0]}`);
    err.status = r.status;
    err.noQuota = r.status === 429 && /limit: 0/.test(msg);
    throw err;
  }
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
  return parseJson(text);
}

// Optional backup: Groq (free key at console.groq.com), OpenAI-compatible API.
async function callGroq({ key, model, system, contents, schema }) {
  const messages = [
    { role: 'system', content: `${system}\nReply ONLY with a JSON object matching this schema: ${JSON.stringify(schema)}` },
    ...contents.map((c) => ({ role: c.role === 'model' ? 'assistant' : 'user', content: c.parts.map((p) => p.text).join('') })),
  ];
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages, temperature: 0.7, response_format: { type: 'json_object' } }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Groq ${r.status} (${model}): ${data.error?.message || r.statusText}`);
  return parseJson(data.choices?.[0]?.message?.content);
}

async function ask(req, schema, system, contents) {
  const key = String(req.get('x-gemini-key') || process.env.GEMINI_API_KEY || '').trim();
  const groqKey = String(req.get('x-groq-key') || process.env.GROQ_API_KEY || '').trim();
  const groqModel = String(req.get('x-groq-model') || 'llama-3.3-70b-versatile').trim();
  if (!key && !groqKey) {
    const e = new Error('No AI key. Get a free Gemini key at aistudio.google.com (or a Groq key at console.groq.com) and paste it in ⚙ Settings.');
    e.status = 400;
    throw e;
  }

  const errors = [];
  if (key) {
    const chosen = String(req.get('x-gemini-model') || 'auto').trim();
    for (const model of await candidates(key, chosen)) {
      try {
        const out = await callGemini({ key, model, system, contents, schema });
        if (lastWorking !== model) console.log(`[interview] using ${model}`);
        lastWorking = model;
        out._model = model;
        return out;
      } catch (err) {
        console.warn(`[interview] ${err.message}`);
        errors.push(err.message);
        if (err.noQuota) noQuota.add(model);
        if (lastWorking === model) lastWorking = null;
        // A bad key won't work with any model: stop early.
        if (err.status === 400 && /API key/i.test(err.message)) break;
        if (err.status === 403) break;
      }
    }
  }
  if (groqKey) {
    try {
      const out = await callGroq({ key: groqKey, model: groqModel, system, contents, schema });
      out._model = `groq:${groqModel}`;
      return out;
    } catch (err) {
      console.warn(`[interview] ${err.message}`);
      errors.push(err.message);
    }
  }
  const e = new Error(
    `No AI model answered.${/429/.test(errors.join()) ? ' The free quota is used up (or this key has no free quota).' : ''}\n`
    + 'Try again later, create a new key in a NEW project at aistudio.google.com, or add a free Groq key in ⚙ Settings.\n\n'
    + `Details:\n- ${errors.slice(0, 5).join('\n- ')}`,
  );
  e.status = 502;
  throw e;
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

// "Ask AI": the user's own question (typed or spoken via Mic) -> an explanation.
const ANSWER_SCHEMA = {
  type: 'OBJECT',
  properties: { answer: { type: 'STRING', description: 'The explanation, in Markdown.' } },
  required: ['answer'],
};
const TUTOR_PROMPT = [
  'You are a friendly computer-science tutor helping a student learn.',
  'Explain clearly and concisely in Markdown: start with a 1-2 sentence summary, then key points as bullets,',
  'and a short code example in a fenced code block when it helps. Keep it under about 250 words unless asked for more.',
  'Questions may come from speech-to-text, so interpret small transcription errors sensibly.',
].join(' ');

// Detect DSA and coding-problem questions automatically.
function isDsaQuestion(question) {
  const q = String(question || '').toLowerCase();

  const patterns = [
    /\bdsa\b/,
    /\bdata structure(s)?\b/,
    /\balgorithm(s)?\b/,
    /\btime complexity\b/,
    /\bspace complexity\b/,
    /\bbig[\s-]?o\b/,
    /\bdry run\b/,
    /\boptimize(d|ation)?\b/,
    /\bbrute force\b/,
    /\btwo sum\b/,
    /\bbinary search\b/,
    /\bsorting\b/,
    /\bsort an array\b/,
    /\bsearch an array\b/,
    /\blinked list\b/,
    /\bbinary tree\b/,
    /\bbinary search tree\b/,
    /\bgraph traversal\b/,
    /\bdepth first search\b/,
    /\bbreadth first search\b/,
    /\bdfs\b/,
    /\bbfs\b/,
    /\bdynamic programming\b/,
    /\brecursion\b/,
    /\bbacktracking\b/,
    /\bsliding window\b/,
    /\btwo pointer(s)?\b/,
    /\bstack\b/,
    /\bqueue\b/,
    /\bheap\b/,
    /\bhashmap\b/,
    /\bhash map\b/,
    /\barray\b/,
    /\bstring\b/,
    /\bpalindrome\b/,
    /\banagram\b/,
    /\bfactorial\b/,
    /\bfibonacci\b/,
    /\bsubarray\b/,
    /\bsubstring\b/,
    /\bleetcode\b/,
    /\bcoding problem\b/,
    /\bsolve this\b/,
    /\bwrite (a |the )?(code|function|program|solution)\b/,
  ];

  return patterns.some((pattern) => pattern.test(q));
}

function isSystemDesignQuestion(question) {
  const q = String(question || '').toLowerCase();

  const patterns = [
    /\bsystem design\b/,
    /\bdesign (a |an )?(system|application|architecture)\b/,
    /\bhld\b/,
    /\blld\b/,
    /\bhigh level design\b/,
    /\blow level design\b/,
    /\barchitecture design\b/,
    /\bscalable system\b/,
    /\bscalability\b/,
    /\bnotification system\b/,
    /\bchat application\b/,
    /\bchat system\b/,
    /\burl shortener\b/,
    /\burl shortening\b/,
    /\bwhatsapp\b/,
    /\buber\b/,
    /\bnetflix\b/,
    /\binstagram\b/,
    /\bdesign (a |the )?(payment|booking|ticket|feed|search|order|ride|food delivery)\b/,
    /\bdistributed system\b/,
    /\bload balancer\b/,
    /\bdesign an? (api|backend)\b/,
  ];

  return patterns.some((pattern) => pattern.test(q));
}

const DSA_TUTOR_PROMPT = [
  'You are an expert Data Structures and Algorithms tutor and technical interviewer.',
  'The student is preparing for Node.js backend developer interviews.',
  'Always provide a COMPLETE and correct solution in JavaScript using Node.js.',
  'Never give an incomplete, abbreviated, or pseudocode-only solution.',
  'Do not follow short-answer or word-limit instructions for DSA questions.',
  'Structure every coding-problem answer using these sections:',
  '1. Problem understanding: explain what is being asked.',
  '2. Approach: explain the logic in beginner-friendly simple English.',
  '3. Complete JavaScript solution: provide executable Node.js code in a fenced code block.',
  '4. Sample input and output.',
  '5. Dry run: explain the solution step by step with sample values.',
  '6. Time complexity and space complexity with reasons.',
  '7. Edge cases to consider.',
  '8. Interview follow-up questions when relevant.',
  'If multiple approaches exist, explain brute force first and then the optimized approach.',
  'Never omit important code lines or replace code with comments such as "rest of the code".',
  'Keep explanations clear and practical. Do not sacrifice completeness to be brief.',
].join(' ');

const SYSTEM_DESIGN_PROMPT = [
  'You are a senior backend architect and system design interviewer.',
  'Explain system design in simple English for a Node.js backend developer.',
  'Be practical, structured and concise. Avoid unnecessary theory.',
  'Use short labelled bullets in the form **Label**: explanation.',
  '',
  'Use these sections in this order:',
  '1. Requirements: functional and non-functional (scale, latency, availability, consistency).',
  '2. Capacity estimates: users, requests per second, storage, with the math shown. Skip if not relevant.',
  '3. High-level architecture: each component, WHERE it sits, WHY it is needed, and WHAT happens if it fails.',
  '4. Architecture diagram: exactly one Mermaid flowchart (rules below).',
  '5. Request flow: numbered steps that follow the diagram.',
  '6. API design: main endpoints with method, path, request body and response.',
  '7. Database design: tables or collections, key fields, indexes, and why SQL or NoSQL.',
  '8. Low-level design: core services, modules or classes and their main methods.',
  '9. Scaling and reliability: caching, load balancing, queues, retries, replication, rate limiting, failure handling.',
  '10. Trade-offs: why each main choice was made and one alternative for each.',
  '',
  'MERMAID RULES:',
  '- Put the diagram in a fenced code block that starts with ```mermaid and ends with ```.',
  '- The first line inside the block is: flowchart TD',
  '- Node IDs use only letters, numbers and underscores.',
  '- Every label is in double-quoted square brackets, for example API["Node.js API Server"].',
  '- Arrows: A --> B. Edge labels: A -->|Request| B.',
  '- Databases use normal rectangles, not special shapes.',
  '- Subgraphs use: subgraph Backend_Core["Backend Core"] and always close with end.',
  '- No HTML, entities, click events, styles, comments, parentheses or special characters in labels.',
  '- Use 6 to 20 nodes. Put one statement per line and why it is using annd what is use case.',
  '',
  'Reference diagram:',
  '```mermaid',
  'flowchart TD',
  '    User["User"] --> LB["Load Balancer"]',
  '    LB --> API["Node.js API Server"]',
  '    API -->|Read| Cache["Redis Cache"]',
  '    API -->|Write| DB["Primary Database"]',
  '    API --> Queue["Message Queue"]',
  '    Queue --> Worker["Background Worker"]',
  '    Worker --> DB',
  '```',
  '',
  'Only include components the requirements actually need.',
  'Use realistic examples such as Redis, Kafka or RabbitMQ, PostgreSQL or MongoDB, and S3.',
  'Always finish every code block and the diagram before ending the answer.',
].join('\n');

router.post('/ask', async (req, res) => {
  try {
    const { question = '', history = [] } = req.body || {};
    const q = String(question).trim().slice(0, 4000);
    if (!q) return res.status(400).json({ error: 'Ask a question first.' });
    const contents = (Array.isArray(history) ? history : []).slice(-8).map((h) => ({
      role: h.role === 'ai' ? 'model' : 'user',
      parts: [{ text: String(h.text || '').slice(0, 6000) }],
    }));
    contents.push({ role: 'user', parts: [{ text: q }] });
    const out = await ask(req, ANSWER_SCHEMA, TUTOR_PROMPT, contents);
    res.json({ answer: out.answer || '', _model: out._model });
  } catch (err) {
    console.error('[ask]', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ---------- Streaming "Ask AI" (text appears as it is generated) ----------
// Reads a Server-Sent-Events body and calls onData(json) for each "data:" line.
async function readSSE(body, onData) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try { onData(JSON.parse(payload)); } catch { /* partial/keep-alive line */ }
    }
  }
}

async function streamGemini({ key, model, system, contents, maxTokens, signal, onText }) {
  const gemma = /^gemma/.test(model);
  const generationConfig = { temperature: 0.6 };
  if (maxTokens > 0) generationConfig.maxOutputTokens = maxTokens;
  // Gemini 2.5 Flash/Flash-Lite "think" before answering; skip that for faster first words.
  if (/2\.5-flash/.test(model)) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  const body = gemma
    ? { contents: [{ role: 'user', parts: [{ text: system }] }, { role: 'model', parts: [{ text: 'Understood.' }] }, ...contents], generationConfig }
    : { systemInstruction: { parts: [{ text: system }] }, contents, generationConfig };
  const r = await fetch(`${API}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
    signal,
  });
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    const msg = data.error?.message || r.statusText;
    const err = new Error(`Gemini ${r.status} (${model}): ${msg.split('\n')[0]}`);
    err.status = r.status;
    err.noQuota = r.status === 429 && /limit: 0/.test(msg);
    throw err;
  }
  await readSSE(r.body, (d) => {
    const t = d.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('');
    if (t) onText(t);
  });
}

async function streamGroq({ key, model, system, contents, maxTokens, signal, onText }) {
  const messages = [
    { role: 'system', content: system },
    ...contents.map((c) => ({ role: c.role === 'model' ? 'assistant' : 'user', content: c.parts.map((p) => p.text).join('') })),
  ];
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages, temperature: 0.6, stream: true, ...(maxTokens > 0 ? { max_tokens: maxTokens } : {}) }),
    signal,
  });
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    throw new Error(`Groq ${r.status} (${model}): ${data.error?.message || r.statusText}`);
  }
  await readSSE(r.body, (d) => {
    const t = d.choices?.[0]?.delta?.content;
    if (t) onText(t);
  });
}

// POST { question, history, style, maxTokens } -> streamed plain text.
router.post('/ask/stream', async (req, res) => {
  const { question = '', history = [], style = '', maxTokens = 0 } = req.body || {};
  const q = String(question).trim().slice(0, 4000);
  if (!q) return res.status(400).json({ error: 'Ask a question first.' });

  const key = String(req.get('x-gemini-key') || process.env.GEMINI_API_KEY || '').trim();
  const groqKey = String(req.get('x-groq-key') || process.env.GROQ_API_KEY || '').trim();
  const groqModel = String(req.get('x-groq-model') || 'llama-3.3-70b-versatile').trim();
  if (!key && !groqKey) {
    return res.status(400).json({ error: 'No AI key. Get a free Gemini key at aistudio.google.com (or a Groq key at console.groq.com) and paste it in ⚙ Settings.' });
  }

  const styleText = String(style || '').trim().slice(0, 1500);

const isDsa = isDsaQuestion(q);
const isSystemDesign = !isDsa && isSystemDesignQuestion(q);

const system = isDsa
  ? DSA_TUTOR_PROMPT
  : isSystemDesign
    ? SYSTEM_DESIGN_PROMPT
    : styleText
      ? `${TUTOR_PROMPT}\n\nThe student wants answers framed like this (follow it strictly):\n${styleText}`
      : TUTOR_PROMPT;
  const contents = (Array.isArray(history) ? history : []).slice(-8).map((h) => ({
    role: h.role === 'ai' ? 'model' : 'user',
    parts: [{ text: String(h.text || '').slice(0, 6000) }],
  }));
  contents.push({ role: 'user', parts: [{ text: q }] });
  const max = isDsa
  ? 8192
  : isSystemDesign
    ? 3000
    : Math.max(0, Math.min(8192, Number(maxTokens) || 0));
  // Stop generating (and stop paying tokens) when the user presses Stop / closes the window.
  const ctrl = new AbortController();
  res.on('close', () => ctrl.abort());

  let started = false;
  const onText = (t) => {
    if (!started) {
      started = true;
      res.status(200);
      res.set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    }
    res.write(t);
  };
  const tryModel = async (label, fn) => {
    res.set('X-AI-Model', label);
    await fn();
    if (!started) onText(''); // empty answer
    lastWorking = label.startsWith('groq:') ? lastWorking : label;
    res.end();
  };

  const errors = [];
  if (key) {
    const chosen = String(req.get('x-gemini-model') || 'auto').trim();
    for (const model of await candidates(key, chosen)) {
      try {
        return await tryModel(model, () => streamGemini({ key, model, system, contents, maxTokens: max, signal: ctrl.signal, onText }));
      } catch (err) {
        if (ctrl.signal.aborted) return res.end();
        if (started) { res.write(`\n\n[stopped: ${err.message}]`); return res.end(); }
        console.warn(`[ask] ${err.message}`);
        errors.push(err.message);
        if (err.noQuota) noQuota.add(model);
        if (err.status === 400 && /API key/i.test(err.message)) break;
        if (err.status === 403) break;
      }
    }
  }
  if (groqKey) {
    try {
      return await tryModel(`groq:${groqModel}`, () => streamGroq({ key: groqKey, model: groqModel, system, contents, maxTokens: max, signal: ctrl.signal, onText }));
    } catch (err) {
      if (ctrl.signal.aborted) return res.end();
      if (started) { res.write(`\n\n[stopped: ${err.message}]`); return res.end(); }
      errors.push(err.message);
    }
  }
  res.status(502).json({
    error: `No AI model answered.${/429/.test(errors.join()) ? ' The free quota is used up (or this key has no free quota).' : ''}\n`
      + 'Try again later, create a new key in a NEW project at aistudio.google.com, or add a free Groq key in ⚙ Settings.\n\n'
      + `Details:\n- ${errors.slice(0, 5).join('\n- ')}`,
  });
});

// Models this Gemini key can use (for the Settings dropdown).
router.get('/models', async (req, res) => {
  try {
    const key = String(req.get('x-gemini-key') || '').trim();
    if (!key) return res.json({ models: [] });
    const names = await listModels(key);
    res.json({ models: names.sort(newerFirst) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.get('/check', async (req, res) => {
  try {
    const out = await ask(req, { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
      'Reply with {"ok": true}.', [{ role: 'user', parts: [{ text: 'ping' }] }]);
    res.json({ ok: Boolean(out.ok), message: `works (model: ${out._model})` });
  } catch (err) {
    res.json({ ok: false, message: err.message });
  }
});

module.exports = router;
