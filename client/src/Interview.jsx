import { useEffect, useRef, useState } from 'react';
import useTranscriber, { getMic } from './useTranscriber.js';

// AI mock interviewer: the AI asks one question at a time, you answer with Mic or by typing,
// and it gives feedback + a score. Only your own answers are sent to the AI.

const TOPICS = [
  ['dsa', 'DSA'],
  ['system-design', 'System design'],
  ['node', 'Node.js'],
  ['theory', 'CS theory (OS, DBMS, CN, OOP)'],
  ['hr', 'HR / behavioural'],
  ['custom', 'Custom…'],
];

export async function geminiHeaders() {
  const st = (await window.popup?.getSettings?.()) || {};
  return {
    'Content-Type': 'application/json',
    'X-Gemini-Key': st.geminiKey || '',
    'X-Gemini-Model': st.geminiModel || 'auto',
    'X-Groq-Key': st.groqKey || '',
    'X-Groq-Model': st.groqModel || '',
  };
}

async function post(path, body) {
  const res = await fetch(`/api/interview/${path}`, {
    method: 'POST',
    headers: await geminiHeaders(),
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (HTTP ${res.status})`);
  return data;
}

// Which AI model answered (shown small in the header).
export function modelLabel(m) {
  return m ? m.replace(/^groq:/, 'Groq · ') : '';
}

function speak(text, on) {
  if (!on || !window.speechSynthesis || !text) return;
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 1;
  window.speechSynthesis.speak(u);
}

export default function Interview({ openSettings }) {
  // The current session is saved, so it survives tab switches and app restarts.
  const saved = (() => { try { return JSON.parse(localStorage.getItem('iv.session')) || {}; } catch { return {}; } })();
  const [phase, setPhase] = useState(saved.phase || 'setup'); // setup | running | done
  const [topic, setTopic] = useState(localStorage.getItem('iv.topic') || 'dsa');
  const [custom, setCustom] = useState(localStorage.getItem('iv.custom') || '');
  const [difficulty, setDifficulty] = useState(localStorage.getItem('iv.difficulty') || 'medium');
  const [voice, setVoice] = useState(localStorage.getItem('iv.voice') !== 'off');
  const [turns, setTurns] = useState(saved.turns || []); // { role, text, feedback?, score?, modelAnswer? }
  const [answer, setAnswer] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [summary, setSummary] = useState(saved.summary || null);
  const [usedModel, setUsedModel] = useState(saved.usedModel || '');

  useEffect(() => {
    localStorage.setItem('iv.session', JSON.stringify({ phase, turns, summary, usedModel }));
  }, [phase, turns, summary, usedModel]);
  const listRef = useRef(null);

  const mic = useTranscriber((t) => setAnswer((a) => (a ? `${a} ${t}` : t)), setError);

  useEffect(() => {
    localStorage.setItem('iv.topic', topic);
    localStorage.setItem('iv.custom', custom);
    localStorage.setItem('iv.difficulty', difficulty);
    localStorage.setItem('iv.voice', voice ? 'on' : 'off');
  }, [topic, custom, difficulty, voice]);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [turns, summary, loading]);

  useEffect(() => () => window.speechSynthesis?.cancel(), []);

  const setup = { topic, custom, difficulty };
  const history = (list) => list.map(({ role, text }) => ({ role, text }));

  const start = async () => {
    setError('');
    setSummary(null);
    setTurns([]);
    setPhase('running');
    setLoading(true);
    try {
      const out = await post('turn', { ...setup, history: [] });
      setUsedModel(out._model || '');
      setTurns([{ role: 'interviewer', text: out.question }]);
      speak(out.question, voice);
    } catch (err) {
      setError(err.message);
      setPhase('setup');
    } finally {
      setLoading(false);
    }
  };

  const submit = async () => {
    const text = answer.trim();
    if (!text || loading) return;
    if (mic.active) mic.stop();
    setError('');
    const withAnswer = [...turns, { role: 'candidate', text }];
    setTurns(withAnswer);
    setAnswer('');
    setLoading(true);
    try {
      const out = await post('turn', { ...setup, history: history(withAnswer) });
      setUsedModel(out._model || '');
      const graded = withAnswer.map((t, i) => (i === withAnswer.length - 1
        ? { ...t, feedback: out.feedback, score: out.score, modelAnswer: out.modelAnswer }
        : t));
      setTurns([...graded, { role: 'interviewer', text: out.question }]);
      speak(`${out.feedback} Next question. ${out.question}`, voice);
    } catch (err) {
      setError(err.message);
      setAnswer(text);
      setTurns(turns);
    } finally {
      setLoading(false);
    }
  };

  const finish = async () => {
    if (mic.active) mic.stop();
    window.speechSynthesis?.cancel();
    if (!turns.some((t) => t.role === 'candidate')) { setPhase('setup'); return; }
    setLoading(true);
    setError('');
    try {
      setSummary(await post('summary', { ...setup, history: history(turns) }));
      setPhase('done');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const scores = turns.filter((t) => typeof t.score === 'number').map((t) => t.score);
  const avg = scores.length ? (scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1) : null;

  if (phase === 'setup') {
    return (
      <div className="iv">
        <div className="iv-setup">
          <label>Topic</label>
          <select value={topic} onChange={(e) => setTopic(e.target.value)}>
            {TOPICS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          {topic === 'custom' && (
            <input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="e.g. React hooks, SQL joins, Java OOP" />
          )}
          <label>Difficulty</label>
          <div className="seg">
            {['easy', 'medium', 'hard'].map((d) => (
              <button key={d} className={difficulty === d ? 'on' : 'ghost'} onClick={() => setDifficulty(d)}>{d}</button>
            ))}
          </div>
          <label className="check">
            <input type="checkbox" checked={voice} onChange={(e) => setVoice(e.target.checked)} /> Read questions aloud
          </label>
          <button className="primary" onClick={start} disabled={loading}>{loading ? 'Starting…' : '▶ Start interview'}</button>
          <p className="muted">Uses Gemini (free key from aistudio.google.com) or Groq — set it in <a href="#" onClick={(e) => { e.preventDefault(); openSettings(); }}>⚙ Settings</a>. Answer with 🎤 Mic or by typing.</p>
        </div>
        {error && <p className="error" onClick={() => setError('')}>{error}</p>}
      </div>
    );
  }

  return (
    <div className="iv">
      <div className="iv-bar">
        <span className="muted">{TOPICS.find(([id]) => id === topic)?.[1]} · {difficulty}{avg ? ` · avg ${avg}/10` : ''}{usedModel ? ` · ${modelLabel(usedModel)}` : ''}</span>
        <label className="check"><input type="checkbox" checked={voice} onChange={(e) => setVoice(e.target.checked)} /> 🔈</label>
        {phase === 'running'
          ? <button className="ghost small" onClick={finish} disabled={loading}>End & summary</button>
          : <button className="ghost small" onClick={() => setPhase('setup')}>New interview</button>}
      </div>

      <div className="iv-list" ref={listRef}>
        {turns.map((t, i) => (
          <div key={i} className={`iv-msg ${t.role}`}>
            <b>{t.role === 'interviewer' ? '🎯 Interviewer' : '🙋 You'}</b>
            <p>{t.text}</p>
            {t.role === 'interviewer' && voice && (
              <button className="ghost tiny" onClick={() => speak(t.text, true)}>🔈 replay</button>
            )}
            {t.feedback && (
              <div className="iv-fb">
                <span className="score">{t.score}/10</span> {t.feedback}
                {t.modelAnswer && (
                  <details><summary>Model answer</summary><p>{t.modelAnswer}</p></details>
                )}
              </div>
            )}
          </div>
        ))}
        {loading && <p className="muted">Interviewer is thinking…</p>}
        {summary && (
          <div className="iv-summary">
            <b>Session summary · {summary.overall}/10</b>
            <p>{summary.summary}</p>
            {summary.strengths?.length > 0 && <><b>Strengths</b><ul>{summary.strengths.map((s, i) => <li key={i}>{s}</li>)}</ul></>}
            {summary.improve?.length > 0 && <><b>Work on</b><ul>{summary.improve.map((s, i) => <li key={i}>{s}</li>)}</ul></>}
          </div>
        )}
      </div>

      {error && <p className="error" onClick={() => setError('')}>{error}</p>}

      {phase === 'running' && (
        <div className="iv-answer">
          <textarea
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            placeholder="Your answer… (type, or press 🎤 and speak)"
            onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit(); }}
          />
          <div className="row">
            <button className={mic.active ? 'live' : ''} onClick={() => (mic.active ? mic.stop() : mic.start(getMic))}>
              🎤 {mic.active ? 'Stop' : 'Speak'}
            </button>
            <button className="primary" onClick={submit} disabled={loading || !answer.trim()} title="Cmd/Ctrl+Enter">
              Send answer
            </button>
          </div>
          {mic.active && <p className="muted">{mic.status || 'listening…'}</p>}
        </div>
      )}
    </div>
  );
}
