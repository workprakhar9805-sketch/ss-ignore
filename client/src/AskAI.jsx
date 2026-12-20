
import { useEffect, useRef, useState } from 'react';
import useTranscriber, {
  getMic,
  getSpeakerStream,
} from './useTranscriber.js';
import Markdown, { speakable } from './Markdown.jsx';
import { geminiHeaders, modelLabel } from './Interview.jsx';

const AUTO_SEND_MS = 2500;
const SYSTEM_LISTEN_SEND_MS = 2000;

export const STYLE_PRESETS = {
  short: {
    label: 'Short',
    maxTokens: 300,
    text: 'Answer in at most 5 short bullet points (under 120 words). Add code only if it is essential, max 10 lines.',
  },
  interview: {
    label: 'Interview-style',
    maxTokens: 500,
    text: 'Answer the way a strong candidate would say it in an interview: a 1-line definition, 3-4 key points, one real-world example, and the time/space complexity or trade-offs if relevant. Under 180 words.',
  },
  detailed: {
    label: 'Detailed',
    maxTokens: 1500,
    text: 'Explain thoroughly with headings, bullet points, a code example and common pitfalls.',
  },
  custom: {
    label: 'Custom',
    maxTokens: 500,
    text: '',
  },
};

const LENGTHS = [
  [300, 'Short (~200 words)'],
  [600, 'Medium (~400 words)'],
  [1500, 'Long'],
  [0, 'No limit'],
];

function speak(text, on) {
  if (!on || !window.speechSynthesis || !text) return;

  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(
    new SpeechSynthesisUtterance(speakable(text))
  );
}

export default function AskAI({
  openSettings,
  speakerSource = 'system',
}) {
  const [question, setQuestion] = useState('');
  const [chats, setChats] = useState([]);
  const [currentId, setCurrentId] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  const current = chats.find((c) => c.id === currentId);
  const chat = current?.messages || [];

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const [voice, setVoice] = useState(
    localStorage.getItem('ask.voice') === 'on'
  );

  const [autoSend, setAutoSend] = useState(
    localStorage.getItem('ask.auto') !== 'off'
  );

  const listRef = useRef(null);
  const abortRef = useRef(null);
  const timer = useRef(null);
  const sendRef = useRef(() => {});
  const loadingRef = useRef(false);
  const chatRef = useRef(chat);

  chatRef.current = chat;

  const systemListenTimerRef = useRef(null);
  const systemQuestionRef = useRef('');
  const pendingSystemQuestionsRef = useRef([]);

  const [systemListenActive, setSystemListenActive] = useState(false);
  const systemListenToggleRef = useRef(() => {});

  const [showStyle, setShowStyle] = useState(false);

  const [styleKey, setStyleKey] = useState(
    localStorage.getItem('ask.styleKey') || 'short'
  );

  const [styleText, setStyleText] = useState(
    localStorage.getItem('ask.styleText') ??
      STYLE_PRESETS.short.text
  );

  const [maxTokens, setMaxTokens] = useState(
    Number(
      localStorage.getItem('ask.maxTokens') ??
        STYLE_PRESETS.short.maxTokens
    )
  );

  const [copiedIndex, setCopiedIndex] = useState(null);

  useEffect(() => {
    localStorage.setItem('ask.styleKey', styleKey);
    localStorage.setItem('ask.styleText', styleText);
    localStorage.setItem('ask.maxTokens', String(maxTokens));
  }, [styleKey, styleText, maxTokens]);

  const pickPreset = (k) => {
    setStyleKey(k);

    if (k !== 'custom') {
      setStyleText(STYLE_PRESETS[k].text);
      setMaxTokens(STYLE_PRESETS[k].maxTokens);
    }
  };

  const copyAnswer = async (text, index) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();

        const success = document.execCommand('copy');
        document.body.removeChild(textarea);

        if (!success) throw new Error('Copy failed');
      }

      setCopiedIndex(index);

      setTimeout(() => {
        setCopiedIndex((current) =>
          current === index ? null : current
        );
      }, 1500);
    } catch {
      setError('Unable to copy. Please select and copy the answer manually.');
    }
  };

  const autoSendRef = useRef(autoSend);
  autoSendRef.current = autoSend;

  const handleVoiceText = (t) => {
    setQuestion((q) => (q ? `${q} ${t}` : t));

    if (autoSendRef.current) {
      clearTimeout(timer.current);

      timer.current = setTimeout(() => {
        sendRef.current();
      }, AUTO_SEND_MS);
    }
  };

  // Existing Mic and Speaker transcribers.
  const mic = useTranscriber(handleVoiceText, setError);
  const speaker = useTranscriber(handleVoiceText, setError);

  // Independent System Listen transcriber.
  const systemListener = useTranscriber(
    (text) => {
      if (!text?.trim()) return;

      systemQuestionRef.current = systemQuestionRef.current
        ? `${systemQuestionRef.current} ${text.trim()}`
        : text.trim();

      setQuestion(systemQuestionRef.current);

      clearTimeout(systemListenTimerRef.current);

      systemListenTimerRef.current = setTimeout(() => {
        const finalQuestion = systemQuestionRef.current.trim();

        if (!finalQuestion) return;

        systemQuestionRef.current = '';
        setQuestion('');

        if (loadingRef.current) {
          pendingSystemQuestionsRef.current.push(finalQuestion);
          return;
        }

        sendRef.current(finalQuestion);
      }, SYSTEM_LISTEN_SEND_MS);
    },
    setError,
    {
      pauseCutMs: 3000,
      maxPieceMs: 60000,
    }
  );

  const toggleSystemListen = () => {
    if (systemListener.active) {
      clearTimeout(systemListenTimerRef.current);

      systemQuestionRef.current = '';
      pendingSystemQuestionsRef.current = [];

      systemListener.stop();
      setSystemListenActive(false);
      setQuestion('');
      return;
    }

    if (mic.active) mic.stop();
    if (speaker.active) speaker.stop();

    systemQuestionRef.current = '';
    pendingSystemQuestionsRef.current = [];

    setError('');

    // Capture system loopback audio, not the physical microphone.
    systemListener.start(getSpeakerStream('system'));
    setSystemListenActive(true);
  };
  systemListenToggleRef.current = toggleSystemListen;

  useEffect(() => {
    const handleShortcut = (e) => {
      if (!e.metaKey || !e.shiftKey) return;

      if (e.code === 'KeyM') {
        e.preventDefault();

        if (mic.active) {
          mic.stop();
        } else {
          if (speaker.active) speaker.stop();
          mic.start(getMic);
        }
      }

      if (e.code === 'KeyS') {
        e.preventDefault();

        if (speaker.active) {
          speaker.stop();
        } else {
          if (mic.active) mic.stop();
          speaker.start(getSpeakerStream(speakerSource));
        }
      }
    };

    window.addEventListener('keydown', handleShortcut);

    return () => {
      window.removeEventListener('keydown', handleShortcut);
    };
  }, [mic.active, speaker.active, speakerSource]);

  useEffect(() => {
    (window.popup?.loadStore?.('ask-history') ||
      Promise.resolve(null)
    ).then((data) => {
      if (data?.chats) {
        setChats(data.chats);
        setCurrentId(data.currentId || null);
      }

      setLoaded(true);
    });
  }, []);

  useEffect(() => {
    if (loaded) {
      window.popup?.saveStore?.('ask-history', {
        chats,
        currentId,
      });
    }
  }, [chats, currentId, loaded]);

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

      const list = exists
        ? all
        : [
            {
              id,
              title: msg.text.slice(0, 60),
              updated: now,
              messages: [],
            },
            ...all,
          ];

      return list
        .map((c) =>
          c.id === id
            ? {
                ...c,
                updated: now,
                messages: [...c.messages, msg],
              }
            : c
        )
        .sort((a, b) => b.updated - a.updated);
    });
  };

  const updateLastMessage = (patch) =>
    setChats((all) =>
      all.map((c) =>
        c.id === idRef.current
          ? {
              ...c,
              messages: c.messages.map((m, i) =>
                i === c.messages.length - 1
                  ? { ...m, ...patch }
                  : m
              ),
            }
          : c
      )
    );

  const dropLastMessage = () =>
    setChats((all) =>
      all
        .map((c) =>
          c.id === idRef.current
            ? {
                ...c,
                messages: c.messages.slice(0, -1),
              }
            : c
        )
        .filter((c) => c.messages.length)
    );

  const newChat = () => {
    setCurrentId(null);
    setShowHistory(false);
    window.speechSynthesis?.cancel();
  };

  const deleteChat = (id) => {
    setChats((all) => all.filter((c) => c.id !== id));

    if (id === currentId) {
      setCurrentId(null);
    }
  };

  useEffect(() => {
    localStorage.setItem('ask.voice', voice ? 'on' : 'off');
  }, [voice]);

  useEffect(() => {
    localStorage.setItem('ask.auto', autoSend ? 'on' : 'off');
  }, [autoSend]);

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [chat, loading]);

  useEffect(() => {
    return () => {
      clearTimeout(timer.current);
      clearTimeout(systemListenTimerRef.current);

      window.speechSynthesis?.cancel();

      mic.stop();
      speaker.stop();
      systemListener.stop();
    };
  }, []);

  const send = async (questionOverride) => {
    clearTimeout(timer.current);

    const q = (
      typeof questionOverride === 'string'
        ? questionOverride
        : question
    ).trim();

    if (!q || loadingRef.current) return;

    setQuestion('');
    setError('');

    window.speechSynthesis?.cancel();

    // Read latest chat history, including previous follow-up answers.
    const history = chatRef.current.map(({ role, text }) => ({
      role,
      text,
    }));

    pushMessage({
      role: 'you',
      text: q,
    });

    setLoading(true);
    loadingRef.current = true;

    const ctrl = new AbortController();
    abortRef.current = ctrl;

    let answer = '';
    let gotAnswer = false;

    try {
      const res = await fetch('/api/interview/ask/stream', {
        method: 'POST',
        headers: await geminiHeaders(),
        body: JSON.stringify({
          question: q,
          history,
          style: styleText,
          maxTokens,
        }),
        signal: ctrl.signal,
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));

        throw new Error(
          data.error || `Request failed (HTTP ${res.status})`
        );
      }

      const model = res.headers.get('X-AI-Model') || '';

      pushMessage({
        role: 'ai',
        text: '',
        model,
        streaming: true,
      });

      gotAnswer = true;

      const reader = res.body.getReader();
      const decoder = new TextDecoder();

      for (;;) {
        const { value, done } = await reader.read();

        if (done) break;

        answer += decoder.decode(value, { stream: true });

        updateLastMessage({ text: answer });
      }

      updateLastMessage({
        text: answer || '(empty answer)',
        streaming: false,
      });

      speak(answer, voice);
    } catch (err) {
      if (err.name === 'AbortError') {
        if (gotAnswer) {
          updateLastMessage({
            text: `${answer}\n\n*(stopped)*`,
            streaming: false,
          });
        } else {
          dropLastMessage();
        }
      } else {
        setError(err.message);

        if (gotAnswer) {
          updateLastMessage({ streaming: false });
        } else {
          dropLastMessage();
          setQuestion(q);
        }
      }
    } finally {
      abortRef.current = null;
      setLoading(false);
      loadingRef.current = false;

      // Send queued system questions one by one.
      if (
        pendingSystemQuestionsRef.current.length > 0 &&
        systemListener.active
      ) {
        const nextQuestion =
          pendingSystemQuestionsRef.current.shift();

        setTimeout(() => {
          sendRef.current(nextQuestion);
        }, 100);
      }
    }
  };

  const stop = () => abortRef.current?.abort();

  sendRef.current = send;

  useEffect(() => {
    const unsubscribe = window.popup?.onShortcut?.(async (action) => {
      if (action === 'system-listen') {
        systemListenToggleRef.current();
        return;
      }
      if (action !== 'screen-question') return;

      if (loadingRef.current) {
        setError('Please wait for the current answer to finish.');
        return;
      }

      try {
        clearTimeout(timer.current);
        setError('');

        if (!window.popup?.captureQuestionScreenText) {
          throw new Error('Screen capture is not available.');
        }

        const text = await window.popup.captureQuestionScreenText();

        if (!text?.trim()) {
          setError('No readable text found on the screen.');
          return;
        }

        sendRef.current(text);
      } catch (err) {
        setError(err.message || 'Screen capture failed.');
      }
    });

    return () => unsubscribe?.();
  }, []);

  return (
    <div className="iv">
      <div className="iv-bar">
        <span className="muted iv-chat-title">
          {current
            ? current.title
            : 'New chat: ask by typing or with 🎤'}
        </span>

        <label className="check iv-compact-control" title="Read answers aloud">
          <input
            type="checkbox"
            checked={voice}
            onChange={(e) => setVoice(e.target.checked)}
          />
          🔈
        </label>

        <button
          className="ghost small iv-compact-control"
          onClick={() => setShowStyle(!showStyle)}
          title="How answers should be framed"
        >
          ✏️ Style
        </button>

        <button
          className="ghost small iv-compact-control"
          onClick={() => setShowHistory(!showHistory)}
        >
          🕘 History ({chats.length})
        </button>

        <button
          className="ghost small iv-compact-control"
          onClick={newChat}
          disabled={!currentId}
        >
          ＋ New
        </button>
      </div>

      {showStyle && (
        <div className="history style-panel">
          <div className="seg">
            {Object.entries(STYLE_PRESETS).map(([k, p]) => (
              <button
                key={k}
                className={styleKey === k ? 'on' : 'ghost'}
                onClick={() => pickPreset(k)}
              >
                {p.label}
              </button>
            ))}
          </div>

          <textarea
            value={styleText}
            onChange={(e) => {
              setStyleText(e.target.value);
              setStyleKey('custom');
            }}
            placeholder="How should answers be framed?"
          />

          <label className="row-mini">
            Max length

            <select
              value={maxTokens}
              onChange={(e) => setMaxTokens(Number(e.target.value))}
            >
              {LENGTHS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>

            <span className="muted">
              shorter = fewer tokens, faster
            </span>
          </label>
        </div>
      )}

      {showHistory && (
        <div className="history">
          {chats.length === 0 && (
            <p className="muted">No saved chats yet.</p>
          )}

          {chats.map((c) => (
            <div
              key={c.id}
              className={`history-item ${
                c.id === currentId ? 'on' : ''
              }`}
            >
              <button
                className="ghost history-title"
                onClick={() => {
                  setCurrentId(c.id);
                  setShowHistory(false);
                }}
              >
                <span>{c.title}</span>

                <small className="muted">
                  {new Date(c.updated).toLocaleString()} ·{' '}
                  {c.messages.length} msgs
                </small>
              </button>

              <button
                className="ghost tiny"
                title="Delete chat"
                onClick={() => deleteChat(c.id)}
              >
                🗑
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="iv-list" ref={listRef}>
        {chat.length === 0 && !loading && (
          <p className="muted">
            Example: press 🎤 and say "What is Node.js?".
            Uses your Gemini/Groq key from{' '}
            <a
              href="#"
              onClick={(e) => {
                e.preventDefault();
                openSettings();
              }}
            >
              ⚙ Settings
            </a>.
          </p>
        )}

        {chat.map((m, i) => (
          <div
            key={i}
            className={`iv-msg ${
              m.role === 'ai' ? 'interviewer' : 'candidate'
            }`}
          >
            <b>{m.role === 'ai' ? '🤖 AI' : '🙋 You'}</b>

            {m.role === 'ai' ? (
              <Markdown text={m.text} />
            ) : (
              <p>{m.text}</p>
            )}

            {m.role === 'ai' && !m.streaming && (
              <div className="row-mini">
                <button
                  className="ghost tiny"
                  onClick={() => copyAnswer(m.text, i)}
                >
                  {copiedIndex === i ? '✓ Copied' : 'Copy'}
                </button>

                {m.model && (
                  <span className="muted">
                    {modelLabel(m.model)}
                  </span>
                )}
              </div>
            )}
          </div>
        ))}

        {loading && !chat[chat.length - 1]?.streaming && (
          <p className="muted">Thinking…</p>
        )}
      </div>

      {error && (
        <p className="error" onClick={() => setError('')}>
          {error}
        </p>
      )}

      <div className="iv-answer">
        <textarea
          value={question}
          onChange={(e) => {
            setQuestion(e.target.value);
            clearTimeout(timer.current);
          }}
          placeholder="Type your question, or press 🎤 / 🔊..."
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
        />

        <div className="row">
          <button
            className={mic.active ? 'live' : ''}
            onClick={() =>
              mic.active ? mic.stop() : mic.start(getMic)
            }
          >
            🎤 {mic.active ? 'Stop Mic' : 'Speak'}
          </button>

          <button
            className={speaker.active ? 'live' : ''}
            onClick={() =>
              speaker.active
                ? speaker.stop()
                : speaker.start(getSpeakerStream(speakerSource))
            }
          >
            🔊 {speaker.active ? 'Stop Speaker' : 'Speaker'}
          </button>

          <button
            className={systemListenActive ? 'live' : ''}
            onClick={toggleSystemListen}
            title="Listen to system audio and answer automatically"
          >
            {systemListenActive
              ? '■ Stop System Listen'
              : '🎧 System Listen'}
          </button>

          {loading ? (
            <button className="live" onClick={stop}>
              ■ Stop
            </button>
          ) : (
            <button
              className="primary"
              onClick={send}
              disabled={!question.trim()}
              title="Enter"
            >
              Ask
            </button>
          )}
        </div>

        <label className="check small-check">
          <input
            type="checkbox"
            checked={autoSend}
            onChange={(e) => setAutoSend(e.target.checked)}
          />
          Send automatically when I stop talking
        </label>

        {mic.active && (
          <p className="muted">
            🎤 Mic: {mic.status || 'listening…'}
          </p>
        )}

        {speaker.active && (
          <p className="muted">
            🔊 Speaker: {speaker.status || 'listening…'}
          </p>
        )}

        {systemListenActive && (
          <p className="muted">
            🎧 System Listen: {systemListener.status || 'listening to system audio…'}
          </p>
        )}
      </div>
    </div>
  );
}
