import { useEffect, useRef, useState } from 'react';
import useTranscriber, { getMic } from './useTranscriber.js';
import Markdown, { speakable } from './Markdown.jsx';
import { geminiHeaders, modelLabel } from './Interview.jsx';

// "Ask AI": ask your OWN question by typing or with the Mic, and get an explanation.
// Only what you type or say into the Mic is sent (never Speaker or SS text).

const AUTO_SEND_MS = 2500;

// Answer-style presets. The text is sent with every question, so the AI frames answers your way.
export const STYLE_PRESETS = {
  short: { label: 'Short', maxTokens: 300, text: 'Answer in at most 5 short bullet points (under 120 words). Add code only if it is essential, max 10 lines.' },
  interview: { label: 'Interview-style', maxTokens: 500, text: 'Answer the way a strong candidate would say it in an interview: a 1-line definition, 3-4 key points, one real-world example, and the time/space complexity or trade-offs if relevant. Under 180 words.' },
  detailed: { label: 'Detailed', maxTokens: 1500, text: 'Explain thoroughly with headings, bullet points, a code example and common pitfalls.' },
  custom: { label: 'Custom', maxTokens: 500, text: '' },
};
const LENGTHS = [[300, 'Short (~200 words)'], [600, 'Medium (~400 words)'], [1500, 'Long'], [0, 'No limit']]; // with auto-send on: send after this long without new speech

function speak(text, on) {
  if (!on || !window.speechSynthesis || !text) return;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(new SpeechSynthesisUtterance(speakable(text)));
}

export default function AskAI({ openSettings }) {
  const [question, setQuestion] = useState('');
  // Chat history: saved to a file in the app's data folder, so it survives restarts.
  const [chats, setChats] = useState([]); // [{ id, title, updated, messages: [{ role, text, model? }] }]
  const [currentId, setCurrentId] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const current = chats.find((c) => c.id === currentId);
  const chat = current?.messages || [];
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [voice, setVoice] = useState(localStorage.getItem('ask.voice') === 'on');
  const [autoSend, setAutoSend] = useState(localStorage.getItem('ask.auto') !== 'off');
  const listRef = useRef(null);
  const abortRef = useRef(null);
  const [showStyle, setShowStyle] = useState(false);
  const [styleKey, setStyleKey] = useState(localStorage.getItem('ask.styleKey') || 'short');
  const [styleText, setStyleText] = useState(localStorage.getItem('ask.styleText') ?? STYLE_PRESETS.short.text);
  const [maxTokens, setMaxTokens] = useState(Number(localStorage.getItem('ask.maxTokens') ?? STYLE_PRESETS.short.maxTokens));
  useEffect(() => {
    localStorage.setItem('ask.styleKey', styleKey);
    localStorage.setItem('ask.styleText', styleText);
    localStorage.setItem('ask.maxTokens', String(maxTokens));
  }, [styleKey, styleText, maxTokens]);
  const pickPreset = (k) => {
    setStyleKey(k);
    if (k !== 'custom') { setStyleText(STYLE_PRESETS[k].text); setMaxTokens(STYLE_PRESETS[k].maxTokens); }
  };
  const timer = useRef(null);
  const sendRef = useRef(() => {});

  const mic = useTranscriber((t) => {
    setQuestion((q) => (q ? `${q} ${t}` : t));
    if (autoSendRef.current) {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => sendRef.current(), AUTO_SEND_MS);
    }
  }, setError);
  const autoSendRef = useRef(autoSend);
  autoSendRef.current = autoSend;

  useEffect(() => {
    (window.popup?.loadStore?.('ask-history') || Promise.resolve(null)).then((data) => {
      if (data?.chats) { setChats(data.chats); setCurrentId(data.currentId || null); }
      setLoaded(true);
    });
  }, []);
  useEffect(() => {
    if (loaded) window.popup?.saveStore?.('ask-history', { chats, currentId });
  }, [chats, currentId, loaded]);

  // Adds a message to the current chat (creating the chat on the first question).
  const idRef = useRef(currentId);
  idRef.current = currentId;
  const pushMessage = (msg) => {
    let id = idRef.current;
    if (!id) {
      id = `c${Date.now()}`;
      idRef.current = id;
      setCurrentId(id);
    }
    setChats((all) => {
      const now = Date.now();
      const exists = all.some((c) => c.id === id);
      const list = exists ? all : [{ id, title: msg.text.slice(0, 60), updated: now, messages: [] }, ...all];
      return list
        .map((c) => (c.id === id ? { ...c, updated: now, messages: [...c.messages, msg] } : c))
        .sort((a, b) => b.updated - a.updated);
    });
  };
  // Replaces the last message of the current chat (used while an answer streams in).
  const updateLastMessage = (patch) => setChats((all) => all.map((c) => (c.id === idRef.current
    ? { ...c, messages: c.messages.map((m, i) => (i === c.messages.length - 1 ? { ...m, ...patch } : m)) }
    : c)));
  const dropLastMessage = () => setChats((all) => all
    .map((c) => (c.id === idRef.current ? { ...c, messages: c.messages.slice(0, -1) } : c))
    .filter((c) => c.messages.length));
  const newChat = () => { setCurrentId(null); setShowHistory(false); window.speechSynthesis?.cancel(); };
  const deleteChat = (id) => {
    setChats((all) => all.filter((c) => c.id !== id));
    if (id === currentId) setCurrentId(null);
  };

  useEffect(() => { localStorage.setItem('ask.voice', voice ? 'on' : 'off'); }, [voice]);
  useEffect(() => { localStorage.setItem('ask.auto', autoSend ? 'on' : 'off'); }, [autoSend]);
  useEffect(() => { if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; }, [chat, loading]);
  useEffect(() => () => { clearTimeout(timer.current); window.speechSynthesis?.cancel(); }, []);

  const send = async () => {
    clearTimeout(timer.current);
    const q = question.trim();
    if (!q || loading) return;
    setQuestion('');
    setError('');
    window.speechSynthesis?.cancel();
    const history = chat.map(({ role, text }) => ({ role, text }));
    pushMessage({ role: 'you', text: q });
    setLoading(true);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    let answer = '';
    let gotAnswer = false;
    try {
      const res = await fetch('/api/interview/ask/stream', {
        method: 'POST',
        headers: await geminiHeaders(),
        body: JSON.stringify({ question: q, history, style: styleText, maxTokens }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `Request failed (HTTP ${res.status})`);
      }
      const model = res.headers.get('X-AI-Model') || '';
      pushMessage({ role: 'ai', text: '', model, streaming: true });
      gotAnswer = true;
      // Show the answer as it arrives, piece by piece.
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        answer += decoder.decode(value, { stream: true });
        updateLastMessage({ text: answer });
      }
      updateLastMessage({ text: answer || '(empty answer)', streaming: false });
      speak(answer, voice);
    } catch (err) {
      if (err.name === 'AbortError') {
        if (gotAnswer) updateLastMessage({ text: `${answer}\n\n*(stopped)*`, streaming: false });
        else dropLastMessage();
      } else {
        setError(err.message);
        if (gotAnswer) updateLastMessage({ streaming: false });
        else { dropLastMessage(); setQuestion(q); }
      }
    } finally {
      abortRef.current = null;
      setLoading(false);
    }
  };
  const stop = () => abortRef.current?.abort();
  sendRef.current = send;

  return (
    <div className="iv">
      <div className="iv-bar">
        <span className="muted">{current ? current.title : 'New chat: ask by typing or with 🎤'}</span>
        <label className="check" title="Read answers aloud"><input type="checkbox" checked={voice} onChange={(e) => setVoice(e.target.checked)} /> 🔈</label>
        <button className="ghost small" onClick={() => setShowStyle(!showStyle)} title="How answers should be framed">✏️ Style</button>
        <button className="ghost small" onClick={() => setShowHistory(!showHistory)}>🕘 History ({chats.length})</button>
        <button className="ghost small" onClick={newChat} disabled={!currentId}>＋ New chat</button>
      </div>

      {showStyle && (
        <div className="history style-panel">
          <div className="seg">
            {Object.entries(STYLE_PRESETS).map(([k, p]) => (
              <button key={k} className={styleKey === k ? 'on' : 'ghost'} onClick={() => pickPreset(k)}>{p.label}</button>
            ))}
          </div>
          <textarea
            value={styleText}
            onChange={(e) => { setStyleText(e.target.value); setStyleKey('custom'); }}
            placeholder="How should answers be framed? e.g. 3 bullets, simple English, Java code only"
          />
          <label className="row-mini">Max length
            <select value={maxTokens} onChange={(e) => setMaxTokens(Number(e.target.value))}>
              {LENGTHS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
            <span className="muted">shorter = fewer tokens, faster</span>
          </label>
        </div>
      )}

      {showHistory && (
        <div className="history">
          {chats.length === 0 && <p className="muted">No saved chats yet.</p>}
          {chats.map((c) => (
            <div key={c.id} className={`history-item ${c.id === currentId ? 'on' : ''}`}>
              <button className="ghost history-title" onClick={() => { setCurrentId(c.id); setShowHistory(false); }}>
                <span>{c.title}</span>
                <small className="muted">{new Date(c.updated).toLocaleString()} · {c.messages.length} msgs</small>
              </button>
              <button className="ghost tiny" title="Delete chat" onClick={() => deleteChat(c.id)}>🗑</button>
            </div>
          ))}
        </div>
      )}

      <div className="iv-list" ref={listRef}>
        {chat.length === 0 && !loading && (
          <p className="muted">
            Example: press 🎤 and say "What is Node.js?". Uses your Gemini/Groq key from{' '}
            <a href="#" onClick={(e) => { e.preventDefault(); openSettings(); }}>⚙ Settings</a>.
          </p>
        )}
        {chat.map((m, i) => (
          <div key={i} className={`iv-msg ${m.role === 'ai' ? 'interviewer' : 'candidate'}`}>
            <b>{m.role === 'ai' ? '🤖 AI' : '🙋 You'}</b>
            {m.role === 'ai' ? <Markdown text={m.text} /> : <p>{m.text}</p>}
            {m.role === 'ai' && !m.streaming && (
              <div className="row-mini">
                <button className="ghost tiny" onClick={() => navigator.clipboard.writeText(m.text)}>Copy</button>
                <button className="ghost tiny" onClick={() => speak(m.text, true)}>🔈 Read</button>
                {m.model && <span className="muted">{modelLabel(m.model)}</span>}
              </div>
            )}
          </div>
        ))}
        {loading && !chat[chat.length - 1]?.streaming && <p className="muted">Thinking…</p>}
      </div>

      {error && <p className="error" onClick={() => setError('')}>{error}</p>}

      <div className="iv-answer">
        <textarea
          value={question}
          onChange={(e) => { setQuestion(e.target.value); clearTimeout(timer.current); }}
          placeholder="Type your question, or press 🎤 and speak…"
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
        />
        <div className="row">
          <button className={mic.active ? 'live' : ''} onClick={() => (mic.active ? mic.stop() : mic.start(getMic))}>
            🎤 {mic.active ? 'Stop' : 'Speak'}
          </button>
          {loading
            ? <button className="live" onClick={stop}>■ Stop</button>
            : <button className="primary" onClick={send} disabled={!question.trim()} title="Enter">Ask</button>}
        </div>
        <label className="check small-check">
          <input type="checkbox" checked={autoSend} onChange={(e) => setAutoSend(e.target.checked)} /> Send automatically when I stop talking
        </label>
        {mic.active && <p className="muted">{mic.status || 'listening…'}</p>}
      </div>
    </div>
  );
}
