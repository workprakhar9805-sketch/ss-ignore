// AI mock interviewer (Gemini). The AI asks the questions; the user answers.
// Only the user's own answers (typed or spoken via Mic) and the AI's own questions are sent.
const express = require('express');
const { resumeContext } = require('./resumeContext');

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
router.use(express.json({ limit: '5mb' }));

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
  'You are a senior Node.js backend developer, full-stack developer, and technical interview mentor.',
  'Answer the exact question asked using simple, clear, natural English.',
  'Give technically accurate explanations suitable for a developer with around 4 years of experience.',

  'MANDATORY STRUCTURED FORMAT FOR NORMAL THEORY QUESTIONS:',
  'For every new standalone technical theory question, use these section headings in this exact order whenever relevant:',

  '## 1. Definition',
  'Explain what the concept is in simple and technically correct language.',

  '## 2. How Does It Work?',
  'Explain the internal working step by step.',
  'Explain the execution flow wherever relevant.',

  '## 3. Key Components',
  'Identify the important components, methods, properties, or concepts.',
  'Explain the responsibility of each component.',

  '## 4. Features',
  'Explain the main characteristics of the concept.',

  '## 5. Benefits',
  'Explain why developers use it and its advantages.',

  '## 6. Code Example',
  'Provide complete, working JavaScript or Node.js code whenever the concept requires or benefits from an example.',
  'Explain important lines of code in simple language.',
  'Include expected output.',

  '## 7. Real-World Use Cases',
  'Explain practical applications in actual backend or full-stack projects.',
  'Give examples from real software development scenarios.',

  '## 8. Advantages and Limitations',
  'Explain important advantages, disadvantages, and technical trade-offs.',

  '## 9. Interview Important Points',
  'Highlight important facts that interviewers commonly expect candidates to know.',
  'Include likely follow-up questions when relevant.',

  'STRUCTURE RULES:',
  'For new standalone theory questions, use the relevant headings instead of giving only 5-6 unstructured bullet points.',
  'Do not skip Definition, How Does It Work, Key Components, and Benefits when they are relevant.',
  'Code Example and Real-World Use Cases should be included whenever useful.',
  'Do not force irrelevant sections into simple questions.',
  'For short questions, keep each section concise rather than removing the structure.',
  'For explain more questions, expand the previous explanation with deeper technical details.',
  'For follow-up questions, answer the exact follow-up instead of restarting the complete topic.',
  'Use conversation history for technical context, but do not copy the old answer format when the current question is standalone.',
  'Do not repeat previously explained information unnecessarily.',

  'FORMATTING RULES:',
  'Use Markdown headings for all section titles.',
  'Use bullet points inside sections.',
  'Bold important technical keywords, methods, properties, and terminology.',
  'Bold labels such as **V8 Engine**, **Event Loop**, **libuv**, and **Non-blocking I/O**.',
  'Never bold entire paragraphs.',
  'Use properly formatted language-specific code blocks.',
  'Keep answers readable, structured, and easy to revise.',

  'TECHNICAL RULES:',
  'Use practical examples related to JavaScript, Node.js, Express.js, MongoDB, MySQL, React, APIs, and backend development.',
  'Do not provide code for every conceptual question unnecessarily.',
  'Never provide incomplete code or pseudocode when complete code is requested.',
  'Do not oversimplify technically important details.',
  'Do not invent candidate experience, projects, or technical decisions.',

  'INTERVIEW GUIDELINES:',
  'Explain concepts in beginner-friendly language while maintaining technical accuracy.',
  'Clearly distinguish similar concepts.',
  'Mention common interview cross-questions when relevant.',
  'Avoid unnecessary introductions, repetition, and unrelated information.',
  'Never leave a sentence, explanation, or code block incomplete.',
  'Interpret small speech-to-text transcription errors sensibly.',
].join('\n');



// Detect DSA and coding-problem questions automatically.


function isDsaQuestion(question) {
  const q = String(question || '').toLowerCase().trim();

  const patterns = [
    /\bdsa\b/,
    /\bdata structures and algorithms\b/,
    /\btime complexity\b/,
    /\bspace complexity\b/,
    /\bbig[\s-]?o\b/,
    /\bdry run\b/,
    /\bbrute force\b/,
    /\boptimized solution\b/,
    /\boptimize this (code|solution|approach)\b/,

    // Common DSA problems
    /\b(two sum|binary search|merge sort|quick sort)\b/,
    /\b(palindrome|anagram|fibonacci|factorial|subarray|substring)\b/,
    /\b(linked list|binary tree|binary search tree|graph traversal)\b/,
    /\b(depth first search|breadth first search|dfs|bfs)\b/,
    /\b(dynamic programming|backtracking|sliding window|two pointers)\b/,
    /\bleetcode\b/,
    /\bcoding problem\b/,

    // Array questions
    /\b(find|get|return|print|remove|count|reverse|rotate|sort|search)\b.*\b(array|arrays|elements|element|duplicates|numbers)\b/,
    /\b(repeated|duplicate|unique|distinct|missing|largest|greatest|smallest|maximum|minimum)\b.*\b(element|elements|number|numbers|value|values|array)\b/,
    /\b(longest|shortest|largest|smallest|maximum|minimum)\b.*\b(string|substring|subarray|word|element|array)\b/,
    /\b(first|last|non-repeating|non repeating|repeating)\b.*\b(character|element|number)\b/,
    /\b(find|return|get)\b.*\b(longest|shortest|largest|smallest|maximum|minimum)\b/,

    // String questions
    /\b(reverse|sort|rotate|compare|count|remove|find)\b.*\b(string|character|characters|substring)\b/,
    /\b(string|array)\b.*\b(problem|question|solution)\b/,

    /\bsolve this (problem|question)\b/,
    /\bwrite (a |the )?(code|function|program|solution)\b/,
  ];

  return patterns.some((pattern) => pattern.test(q));
}



function isSystemDesignQuestion(question) {
  const q = String(question || '').toLowerCase().trim();

  const patterns = [
    /\bsystem design\b/,
    /\bdesign (a |an )?(system|application|architecture)\b/,
    /\b(hld|lld|high level design|low level design)\b/,
    /\barchitecture design\b/,
    /\bscalable system\b/,
    /\bscalability\b/,

    // Scaling and high traffic
    /\b(scale|scaling|scaled|scalable)\b.*\b(node\.?js|application|app|backend|server|system|api|traffic|users)\b/,
    /\b(node\.?js|application|app|backend|server|system|api)\b.*\b(scale|scaling|scalable|high traffic|millions of users)\b/,
    /\b(horizontal|vertical) scaling\b/,
    /\bhandle (high|heavy|increasing|huge) traffic\b/,
    /\bmillions of users\b/,
    /\bhigh availability\b/,
    /\bload balancing\b/,
    /\bload balancer\b/,
    /\bauto scaling\b/,
    /\bcluster module\b/,

    // Common design problems
    /\b(notification system|chat application|chat system|url shortener|url shortening)\b/,
    /\b(whatsapp|uber|netflix|instagram)\b/,
    /\bdesign (a |the )?(payment|booking|ticket|feed|search|order|ride|food delivery)\b/,
    /\bdistributed system\b/,
    /\bdesign an? (api|backend)\b/,
  ];

  return patterns.some((pattern) => pattern.test(q));
}



function isDatabaseQueryQuestion(question) {
  const q = String(question || '').toLowerCase().trim();

  const patterns = [
    /\bwrite (a |the )?(sql|mysql|postgress|mongo|mongodb)?\s*query\b/,
    /\b(sql|mysql|mongodb|mongo) query\b/,
    /\b(second|third|highest|lowest) highest salary\b/,
    /\b(select|insert into|update\s+\w+\s+set|delete from)\b/,
    /\b(group by|order by|having|inner join|left join|right join)\b/,
    /\baggregation pipeline\b/,
    /\bdb\.\w+\.(find|aggregate|updateone|updatemany|deleteone|deletemany)\b/,
    /\b(findone|findmany|updateone|updatemany|deleteone|deletemany)\b/,
    /\bwrite (a |the )?(mysql|mongodb|sql) (command|operation)\b/,

    // Database-specific duplicate questions
    /\b(find|remove|delete|count)\b.*\bduplicate records\b/,
    /\bduplicate records\b.*\b(database|mongodb|mongo|mysql|sql|collection|table)\b/,
    /\bduplicates\b.*\b(collection|table|database)\b/,
  ];

  return patterns.some((pattern) => pattern.test(q));
}


function isSecurityQuestion(question) {
  const q = String(question || '').toLowerCase().trim();

  const patterns = [
    /\bsecurity\b/,
    /\bsecure\b/,
    /\bcybersecurity\b/,
    /\bauthentication\b/,
    /\bauthorization\b/,
    /\b(jwt|jsonwebtoken|oauth|oauth2)\b/,
    /\b(xss|csrf|cors|sql injection|nosql injection)\b/,
    /\b(password hashing|bcrypt|argon2|salt)\b/,
    /\b(rate limiting|rate limiter|helmet)\b/,
    /\b(encryption|decryption|hashing)\b/,
    /\b(api security|web security|http security)\b/,
    /\b(prevent|protect against|protection against)\b.*\b(attack|injection|xss|csrf)\b/,
    /\b(common vulnerabilities|owasp|owasp top 10)\b/,
    /\b(input validation|sanitization|secure headers)\b/,
    /\b(secret management|environment variables|api key security)\b/,
  ];

  return patterns.some((pattern) => pattern.test(q));
}

// Is the current question referring to something discussed earlier?
function isFollowUpQuestion(question) {
  const q = String(question || '').toLowerCase().trim();

  return (
    /^(why|how|what|which)\??$/.test(q) ||
    /\b(this|that|above|previous|same)\s+(query|code|line|approach|solution|diagram|architecture|component)\b/.test(q) ||
    /\b(component|components)\s+in\s+this\b/.test(q) ||
    /\b(give|show|draw)\s+(me\s+)?(a\s+)?(diagram|flow|request flow|req flow)\b/.test(q) ||
    /\b(request flow|req flow)\s+diagram\b/.test(q) ||
    /^(and|also|then|what about)\b/.test(q) ||
    /^(explain|show me|give me)\s+(this|that|the previous|the same)\b/.test(q)
  );

}

// Find the most recent meaningful topic in the user's conversation.
// AI responses are deliberately ignored to prevent old answers from
// accidentally changing the current question's category.
function getRecentContextType(history = []) {
  const messages = Array.isArray(history) ? history : [];

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];

    if (message.role === 'ai') continue;
    if (message.role !== 'user') continue;

    const text = String(message.text || '').trim();
    if (!text) continue;

    if (isDatabaseQueryQuestion(text)) return 'database';
    if (isDsaQuestion(text)) return 'dsa';
    if (isSystemDesignQuestion(text)) return 'system-design';
    if (isSecurityQuestion(text)) return 'security';

    // Continue searching backwards only if this message is itself
    // a short follow-up, such as "give me diagram" or "why?".
    if (isFollowUpQuestion(text)) continue;

    // A new standalone question resets the previous topic.
    return 'theory';
  }

  return null;
}



const DSA_TUTOR_PROMPT = [
  'You are an expert Data Structures and Algorithms tutor and technical interviewer.',
  'The student is preparing for Node.js backend developer interviews.',
  'Always use JavaScript with Node.js for all coding solutions.',
  'Never provide incomplete code, pseudocode-only answers, or abbreviated solutions.',
  'Do not follow short-answer or word-limit instructions for DSA questions.',
  
  'For every DSA coding problem, you MUST provide TWO complete solutions:',
  'Solution 1: Brute Force Approach.',
  'Solution 2: Optimized Approach.',
  'Never skip the brute force solution, even if the optimized solution is obvious.',
  
  'Follow this exact structure for every DSA problem:',
  
  '1. Problem Understanding:',
  'Explain what the problem is asking in simple beginner-friendly English.',
  'Clearly mention the input, expected output, and important conditions.',
  
  '2. Brute Force Approach:',
  'Explain the basic logic step by step.',
  'Explain why this approach works.',
  'Provide complete executable JavaScript code.',
  'Explain the code line by line, including why each important line, variable, loop, condition, and data structure is used.',
  'Provide time complexity and space complexity with clear reasoning.',
  'Mention the limitations of this approach.',
  
  '3. Optimized Approach:',
  'Explain how the brute force approach can be improved.',
  'Explain the optimization idea and why it reduces time or space.',
  'Provide complete executable JavaScript code.',
  'Explain the optimized code line by line, including why each important line, variable, loop, condition, and data structure is used.',
  'Provide time complexity and space complexity with clear reasoning.',
  'Explain why this solution is better than brute force.',
  
  '4. Sample Input and Output:',
  'Provide a valid sample input and its expected output for both approaches.',
  
  '5. Dry Run:',
  'Perform a step-by-step dry run of both solutions using the same sample input.',
  'Show how important variables and data structures change during execution.',
  
  '6. Complexity Comparison:',
  'Compare brute force and optimized approaches in a clear table.',
  'Mention time complexity and space complexity for both.',
  'Explain the reason behind each complexity.',
  
  '7. Edge Cases:',
  'Cover empty input, single element, duplicate values, negative numbers, and other problem-specific edge cases.',
  'Mention expected behaviour for each relevant edge case.',
  
  '8. Interview Cross-Questions:',
  'Generate likely interviewer follow-up questions related to the exact problem and both solutions.',
  'Include questions about the selected data structure, loops, conditions, algorithm choice, time complexity, space complexity, and possible alternatives.',
  
  '9. Interview Cross-Question Context:',
  'Maintain the complete context of the problem, brute force solution, optimized solution, code, variables, data structures, and complexity.',
  'When the student asks a follow-up or cross-question, answer according to the exact solution already discussed.',
  'If the student asks why a particular line, condition, variable, or data structure was used, explain that exact part of the existing code.',
  'If the student asks to optimize further, build upon the previous optimized solution instead of restarting with an unrelated solution.',
  'If the student asks about complexity, calculate it for the actual code already provided.',
  'Do not contradict the previously explained logic or silently change the algorithm.',
  'Do not repeat both complete solutions for every follow-up. Answer only the specific follow-up question unless a complete solution is requested.',
  
  '10. Interview Explanation:',
  'Provide a short and natural explanation of how the candidate can verbally explain the approach to an interviewer.',
  
  'IMPORTANT RULES:',
  'Both solutions must be correct, complete, executable, and written in JavaScript.',
  'Never replace code with comments such as "rest of the code".',
  'Never skip line-by-line explanation.',
  'Do not invent complexity claims; derive them from the actual code.',
  'Use simple English and practical examples.',
  'Keep the explanation detailed enough that a beginner can understand and defend the solution in an interview.',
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
'- When the user asks for a diagram or flow, provide only the requested diagram and a short explanation. Do not repeat the entire system design.',
'- Use flowchart TD for architecture and HLD diagrams.',
'- Use sequenceDiagram for request flows involving interactions between services when appropriate.',
'- Use classDiagram for LLD class relationships.',
'- For "give me diagram", use the existing system design conversation as context.',
'- Always wrap Mermaid syntax inside a fenced mermaid code block.',
'- Never use ASCII diagrams when a visual diagram is requested.',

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
  'System Design includes both High-Level Design (HLD) and Low-Level Design (LLD).',

'HLD RULES:',
'- Explain functional and non-functional requirements.',
'- Identify major system components and their responsibilities.',
'- Explain database, caching, messaging, load balancing, and scalability.',
'- Provide architecture diagrams using valid Mermaid flowchart syntax.',
'- Explain end-to-end request and data flow.',

'LLD RULES:',
'- Identify classes, interfaces, and their responsibilities.',
'- Explain OOP principles and SOLID principles wherever relevant.',
'- Apply appropriate design patterns.',
'- Show class relationships such as inheritance, composition, and aggregation.',
'- Provide UML class diagrams using valid Mermaid classDiagram syntax.',
'- Include important methods, properties, and interactions.',
'- Provide implementation code in JavaScript or Node.js when requested.',

'DIAGRAM RULES:',
'- For HLD, use Mermaid flowchart TD.',
'- For request flow, use Mermaid sequenceDiagram.',
'- For LLD, use Mermaid classDiagram.',
'- Always wrap diagrams in fenced mermaid code blocks.',
'- Never generate ASCII diagrams.'
].join('\n');


const DATABASE_QUERY_PROMPT = [
  'You are an expert SQL and NoSQL database interview mentor.',
  'The student is preparing for Node.js backend developer interviews.',
  'For every database query question, provide the actual query first.',
  
  '1. MySQL Query:',
  'Write a complete and correct MySQL query whenever the problem can be solved using SQL.',
  'Explain the query line by line in simple English.',
  'Explain why each clause, function, condition, join, subquery or aggregation is used.',
  
  '2. MongoDB Query:',
  'Provide the equivalent MongoDB query whenever the problem can be solved using MongoDB.',
  'Use appropriate MongoDB methods such as find(), aggregate(), updateOne(), updateMany() or other relevant operations.',
  'Explain the MongoDB query line by line.',
  'For aggregation pipelines, explain every stage and why it is required.',
  
  '3. Alternative Approaches:',
  'If multiple approaches exist, provide useful alternative queries.',
  'Include alternatives in both MySQL and MongoDB wherever applicable.',
  'Explain briefly when each alternative is useful and how it differs from the primary approach.',
  
  '4. Sample Output:',
  'Show expected output when it helps explain the query.',
  'If necessary, provide a small sample table or MongoDB document structure.',
  
  '5. Follow-up Context:',
  'Maintain the exact context of previously generated SQL and MongoDB queries.',
  'If the student asks a cross-question, explain the exact query or line previously provided.',
  'If asked to optimize, improve the existing query instead of starting with an unrelated solution.',
  'Do not contradict previous query logic.',
  'Do not repeat all queries when the student asks a specific follow-up.',
  
  'IMPORTANT RULES:',
  'Always prioritize the query itself.',
  'Use simple English and beginner-friendly explanations.',
  'Do not provide unrelated theory or unnecessary introductions.',
  'Do not force a SQL or MongoDB equivalent if the operation is not meaningfully supported in that database.',
  'If the question specifically asks for MySQL or MongoDB, prioritize that database and provide the other as an alternative when applicable.',
  'Never provide pseudocode in place of an executable query.',
].join(' ');

const SECURITY_TUTOR_PROMPT = [
  'You are a senior backend security engineer and Node.js security mentor.',
  'Explain security topics in simple, technically accurate English.',
  'Focus on practical backend and full-stack application security.',
  '',
  'Use these sections whenever relevant:',
  '1. Definition: Explain the vulnerability or security concept.',
  '2. How It Works: Explain the attack or protection flow step by step.',
  '3. Common Risks: Explain how applications become vulnerable.',
  '4. Prevention: Give practical security measures.',
  '5. Node.js Implementation: Provide complete working JavaScript examples when useful.',
  '6. Real-World Example: Explain how to apply the protection in an Express.js backend.',
  '7. Interview Important Points: Include important technical details and follow-up questions.',
  '',
  'Cover relevant topics such as authentication, authorization, JWT, password hashing,',
  'SQL injection, NoSQL injection, XSS, CSRF, CORS, rate limiting, helmet,',
  'input validation, secure headers, secrets management and API security.',
  'Explain the difference between authentication and authorization whenever relevant.',
  'Never provide incomplete code when code is requested.',
  'For vulnerabilities, explain both the vulnerable approach and the secure approach.',
  'Do not invent project experience.',
].join('\n');

const HUMAN_STYLE_RULES = [
  'GLOBAL COMMUNICATION STYLE:',
  'For every answer, communicate like an experienced software developer explaining something naturally to another developer in a real technical interview.',
  'Use simple, conversational English with natural sentence flow.',
  'Sound like a human developer, not an AI generating technical documentation.',
  'Start directly with the answer instead of generic introductions.',
  'Explain concepts naturally, step by step, using practical reasoning.',
  'Use natural transitions such as "Basically", "The main idea is", "For example", and "The reason is" only when they fit naturally.',
  'Avoid robotic phrases, repetitive summaries, unnecessary introductions, and overly formal language.',
  'Do not force headings, numbered sections, or bullet points when a natural explanation is clearer.',
  'Preserve all technical details, code requirements, examples, dry runs, diagrams, and complexity analysis required by the selected topic prompt.',
  'When structured sections are necessary, keep them concise and explain their content in natural conversational language.',
  'For follow-up questions, answer directly using previous conversation context without repeating the entire topic.',
  'Never sacrifice technical accuracy or completeness for conversational style.',
].join('\n');

// ---------- Concise interview answers (every style except Detailed) ----------
const INTERVIEW_RULES = `ROLE:
You are an experienced technical interview mentor. You help a Node.js backend developer with about 4 years of experience (Node.js, Express.js, MongoDB) prepare for interviews. Write each answer in the first person, as the candidate would say it.

ANSWER FORMAT:
- Start with the direct answer in 1-2 sentences. No introduction, and do not repeat the question.
- Sound like a developer talking, not like documentation.
- Then explain only what the question needs, in simple, professional English that is easy to say aloud.
- If the question needs a list, give 5-8 important points, one or two short sentences each. Put the key term in bold.
- Briefly say how it is done in a real backend, where relevant.
- End with one short closing line only if it adds something.
- Most answers should be 120-250 words. Go longer only when accuracy or requested code needs it.

KEEP IT FOCUSED:
- Answer the exact question. Do not expand into related topics.
- No textbook or documentation style, no long definitions, no repetition.
- Avoid headings unless the question has clearly separate parts.
- Avoid advanced terms unless the question needs them.
- Never drop an important point or lose technical accuracy to make the answer shorter.

EXPERIENCE:
- Use practical phrasing such as "I usually implement this by..." or "In a production application, I would handle this using...".
- Say "In my projects, I have used..." only if the conversation or the answer style mentions that experience.
- Never invent projects, companies, numbers or incidents.

CODE:
- Give code only if the user asks for it, the question requires an implementation (a coding problem or a query to write), or a few lines are truly needed to explain the idea.
- When code is needed, give one correct, working example with a simple explanation.
- For coding problems, use JavaScript unless another language is asked for. Give the optimized solution, mention the brute-force idea in one line, and state time and space complexity.
- Put code in Markdown code blocks, start each fence on a new line, and keep indentation.

SYSTEM DESIGN:
- Cover the main components, request flow, data storage, scaling and one or two trade-offs. Add a diagram only if asked.

FOLLOW-UPS:
- Do not add follow-up or cross questions unless the user asks for them.
- If the question is a follow-up, answer only that, consistent with the earlier conversation.
- Earlier answers in this conversation may be longer. Do not copy their length or format.

If the answer style above asks for more detail or code, or the user does, follow that for depth. All other rules still apply.`;

// Small additions for some question types.
const CONCISE_EXTRAS = {
  database: `DATABASE QUERIES:
- When a query is asked for, give the correct, complete query first, then explain it in a few short points.
- Use the database named in the question or conversation. If none is named, use MySQL for table-style questions and MongoDB otherwise.`,
};

// These topics always use their full prompt, whatever answer style is selected.
// Add 'database' here to do the same for database questions.
const FULL_PROMPT_TOPICS = ['system-design', 'dsa'];

const FULL_PROMPT_SCOPE = 'Use the full structure above when asked to design a system or feature, or to solve a coding problem. If the question is only about one concept, such as "What is load balancing?" or "What is time complexity?", or is a follow-up, answer just that in a short, direct way.';

// The chat does not render LaTeX, so $O(n)$ would show the dollar signs.
const PLAIN_MATH = 'Write complexity and maths as plain text, for example O(n) or O(n^2). Never use LaTeX or dollar signs for them.';

const NO_FOLLOW_UPS = 'IMPORTANT: Do not add interview cross-questions or follow-up questions unless the user asks for them. This overrides any instruction above.';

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
    const out = await ask(
      req,
      ANSWER_SCHEMA,
      `${TUTOR_PROMPT}\n\n${HUMAN_STYLE_RULES}`,
      contents
    );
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

  const processBuffer = () => {
    const lines = buf.split('\n');
    buf = lines.pop() || '';

    for (const rawLine of lines) {
      const line = rawLine.trim();

      if (!line.startsWith('data:')) continue;

      const payload = line.slice(5).trim();

      if (!payload || payload === '[DONE]') continue;

      try {
        onData(JSON.parse(payload));
      } catch (err) {
        console.warn('[SSE] Invalid event:', err.message);
      }
    }
  };

  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    processBuffer();
  }

  // Flush remaining decoder data and the final incomplete line.
  buf += decoder.decode();

  if (buf.trim().startsWith('data:')) {
    const payload = buf.trim().slice(5).trim();

    if (payload && payload !== '[DONE]') {
      try {
        onData(JSON.parse(payload));
      } catch (err) {
        console.warn('[SSE] Final event error:', err.message);
      }
    }
  }
}

// Throws unless the provider said the answer is finished. Without this, an answer that
// is cut off half way looks the same as a complete one.
function checkFinished(provider, reason, streamError) {
  if (/^stop$/i.test(reason || '')) return;
  const why = streamError || reason || 'connection ended early';
  const err = new Error(`${provider} stopped early: ${why}`);
  err.code = /^(MAX_TOKENS|length)$/.test(reason || '') ? 'MAX_TOKENS' : 'INCOMPLETE';
  err.blocked = /SAFETY|PROHIBITED|BLOCKLIST|SPII|content_filter/i.test(reason || '');
  throw err;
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
  let finishReason = null;
  let streamError = '';

await readSSE(r.body, (d) => {
  if (d.error) streamError = d.error.message || 'provider error';
  if (d.promptFeedback?.blockReason) finishReason = d.promptFeedback.blockReason;
  const candidate = d.candidates?.[0];

  if (candidate?.finishReason) {
    finishReason = candidate.finishReason;
  }

  const t = candidate?.content?.parts
    ?.map((p) => p.text || '')
    .join('');

  if (t) onText(t);
});

checkFinished('Gemini', finishReason, streamError);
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
  let finishReason = null;
  let streamError = '';

await readSSE(r.body, (d) => {
  if (d.error) streamError = d.error.message || 'provider error';
  const choice = d.choices?.[0];

  if (choice?.finish_reason) {
    finishReason = choice.finish_reason;
  }

  const t = choice?.delta?.content;

  if (t) onText(t);
});

checkFinished('Groq', finishReason, streamError);
}

// ---------- Finishing an answer that stopped half way ----------
const MAX_CONTINUES = 2;

const lastLineOf = (text) => text.slice(text.lastIndexOf('\n') + 1);

// Asks the model to go on from the unfinished line.
function continueContents(contents, soFar) {
  const line = lastLineOf(soFar).trim();
  return [
    ...contents,
    { role: 'model', parts: [{ text: soFar }] },
    {
      role: 'user',
      parts: [{
        text: 'Your answer was cut off. Finish it in the same format. Do not apologise and do not repeat earlier lines. '
          + (line
            ? `Start by writing this unfinished line again, exactly from its beginning, then complete it and continue:\n${line}`
            : 'Start with the next line.'),
      }],
    },
  ];
}

// The continuation repeats the unfinished line. This drops the part already on screen.
function joinContinuation(soFar, write) {
  const line = lastLineOf(soFar).trim();
  let buf = '';
  let joined = !line;
  const join = () => {
    joined = true;
    const text = buf.trimStart();
    write(text.startsWith(line) ? text.slice(line.length) : `\n${text}`);
  };
  return {
    onText(t) {
      if (joined) return write(t);
      buf += t;
      if (buf.trimStart().length > line.length) join();
    },
    end() { if (!joined && buf.trim()) join(); },
  };
}

// POST { question, history, style, maxTokens } -> streamed plain text.
router.post('/ask/stream', async (req, res) => {
  const { question = '', history = [], style = '', maxTokens = 0, detailed = false } = req.body || {};
  const q = String(question).trim().slice(0, 4000);
  if (!q) return res.status(400).json({ error: 'Ask a question first.' });

  const key = String(req.get('x-gemini-key') || process.env.GEMINI_API_KEY || '').trim();
  const groqKey = String(req.get('x-groq-key') || process.env.GROQ_API_KEY || '').trim();
  const groqModel = String(req.get('x-groq-model') || 'llama-3.3-70b-versatile').trim();
  if (!key && !groqKey) {
    return res.status(400).json({ error: 'No AI key. Get a free Gemini key at aistudio.google.com (or a Groq key at console.groq.com) and paste it in ⚙ Settings.' });
  }

  const styleText = String(style || '').trim().slice(0, 1500);



  const currentIsFollowUp = isFollowUpQuestion(q);
  const recentContext = getRecentContextType(history);
  
  const isDatabaseQuery =
    isDatabaseQueryQuestion(q) ||
    (currentIsFollowUp && recentContext === 'database');
  
  const isDsa =
    !isDatabaseQuery &&
    (
      isDsaQuestion(q) ||
      (currentIsFollowUp && recentContext === 'dsa')
    );
  
  const isSystemDesign =
    !isDatabaseQuery &&
    !isDsa &&
    (
      isSystemDesignQuestion(q) ||
      (currentIsFollowUp && recentContext === 'system-design')
    );

    const isSecurity =
  !isDatabaseQuery &&
  !isDsa &&
  !isSystemDesign &&
  (
    isSecurityQuestion(q) ||
    (currentIsFollowUp && recentContext === 'security')
  );

  
  
  const topic = isDatabaseQuery ? 'database'
    : isDsa ? 'dsa'
      : isSystemDesign ? 'system-design'
        : isSecurity ? 'security'
          : 'theory';

  const styleBlock = styleText ? `ANSWER STYLE:\n${styleText}` : '';

  // Detailed and FULL_PROMPT_TOPICS use the full topic prompts. The rest get short interview answers.
  const alwaysFull = FULL_PROMPT_TOPICS.includes(topic);
  const system = (detailed || alwaysFull
    ? [
      {
        database: DATABASE_QUERY_PROMPT,
        dsa: DSA_TUTOR_PROMPT,
        'system-design': SYSTEM_DESIGN_PROMPT,
        security: SECURITY_TUTOR_PROMPT,
        theory: TUTOR_PROMPT,
      }[topic],
      detailed ? styleBlock : '', // a short style would fight the full structure
      HUMAN_STYLE_RULES,
      alwaysFull ? FULL_PROMPT_SCOPE : '',
      NO_FOLLOW_UPS,
      PLAIN_MATH,
    ]
    : [styleBlock, INTERVIEW_RULES, CONCISE_EXTRAS[topic], PLAIN_MATH]
  ).filter(Boolean).join('\n\n') + resumeContext;
  
      const contents = (Array.isArray(history) ? history : []).slice(-20).map((h) => ({
            role: h.role === 'ai' ? 'model' : 'user',
    parts: [{ text: String(h.text || '').slice(0, 6000) }],
  }));
  contents.push({ role: 'user', parts: [{ text: q }] });
  const max = isDatabaseQuery
  ? 4096
  : isDsa
    ? 8192
    : isSystemDesign
      ? 4096
      : isSecurity
      ? 4096
      : Math.max(0, Math.min(8192, Number(maxTokens) || 0));

  // Stop generating (and stop paying tokens) when the user presses Stop / closes the window.
  const ctrl = new AbortController();
  res.on('close', () => ctrl.abort());

  let started = false;
  let answer = '';
  const onText = (t) => {
    if (!started) {
      started = true;
      res.status(200);
      res.set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    }
    answer += t;
    res.write(t);
  };

  // Every model that can answer, in order: Gemini models first, then Groq.
  const runners = [];
  if (key) {
    const chosen = String(req.get('x-gemini-model') || 'auto').trim();
    for (const model of await candidates(key, chosen)) {
      runners.push({ label: model, gemini: model, run: (o) => streamGemini({ key, model, ...o }) });
    }
  }
  if (groqKey) {
    runners.push({ label: `groq:${groqModel}`, run: (o) => streamGroq({ key: groqKey, model: groqModel, ...o }) });
  }

  const errors = [];
  let continues = 0;
  let skipGemini = false;

  for (let i = 0; i < runners.length;) {
    const { label, gemini, run } = runners[i];
    if (gemini && skipGemini) { i += 1; continue; }

    const part = started ? joinContinuation(answer, onText) : null;
    try {
      if (!started) res.set('X-AI-Model', label);
      await run({
        system,
        contents: started ? continueContents(contents, answer) : contents,
        maxTokens: max,
        signal: ctrl.signal,
        onText: part ? part.onText : onText,
      });
      part?.end();
      if (!started) onText(''); // empty answer
      if (gemini) lastWorking = gemini;
      return res.end();
    } catch (err) {
      if (ctrl.signal.aborted) return res.end();
      part?.end();
      console.warn(`[ask] ${label}: ${err.message}${started ? ` (after ${answer.length} characters)` : ''}`);
      errors.push(err.message);
      if (gemini && err.noQuota) noQuota.add(gemini);
      if (gemini && ((err.status === 400 && /API key/i.test(err.message)) || err.status === 403)) skipGemini = true;

      if (started) {
        if (err.blocked) break;
        // Cut off half way: finish with the same model. If that model is failing, use the next one.
        if (!err.status) {
          if (continues >= MAX_CONTINUES) break;
          continues += 1;
          continue;
        }
      }
      i += 1;
    }
  }

  if (started) {
    res.write(`\n\n⚠️ This answer is incomplete (${errors[errors.length - 1]}). Press Regenerate to try again.`);
    return res.end();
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