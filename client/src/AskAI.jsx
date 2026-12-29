import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import useTranscriber, {
  getMic,
  getSpeakerStream,
} from './useTranscriber.js';
import Markdown, { speakable } from './Markdown.jsx';
import { geminiHeaders, modelLabel } from './Interview.jsx';

const AUTO_SEND_MS = 2500;
const SYSTEM_LISTEN_SEND_MS = 1000;

export const STYLE_PRESETS = {
  short: {
    label: 'Short',
    maxTokens: 1200,
    text: 'Give a concise but complete answer. Use short explanations and relevant examples.',
  },
  interview: {
    label: 'Interview-style',
    maxTokens: 2500,
    text: 'Answer like a strong backend developer in an interview. Give a clear definition, important points, practical example and relevant trade-offs.',
  },
  detailed: {
    label: 'Detailed',
    maxTokens: 4096,
    text: 'Explain thoroughly with headings, bullet points, examples, code and common pitfalls.',
  },
  custom: {
    label: 'Custom',
    maxTokens: 2000,
    text: '',
  },
};

const LENGTHS = [
  [300, 'Short (300 tokens)'],
  [600, 'Medium (600 tokens)'],
  [1200, 'Short+ (1200 tokens)'],
  [1500, 'Long (1500 tokens)'],
  [2000, 'Custom default (2000 tokens)'],
  [2500, 'Interview (2500 tokens)'],
  [4096, 'Detailed (4096 tokens)'],
  [0, 'Provider default'],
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
  const pinAnswerRef = useRef(true); // true = pin the next AI answer once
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
      pauseCutMs: 1500,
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

  // Existing Mic and Speaker shortcuts.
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

  // Regenerate shortcut: Cmd + Shift + G / Ctrl + Shift + G.
  useEffect(() => {
    const handleRegenerateShortcut = (e) => {
      const modifierPressed = e.metaKey || e.ctrlKey;

      if (
        modifierPressed &&
        e.shiftKey &&
        e.code === 'KeyG'
      ) {
        e.preventDefault();

        if (loadingRef.current) return;

        regenerateRef.current();
      }
    };

    window.addEventListener('keydown', handleRegenerateShortcut);

    return () => {
      window.removeEventListener(
        'keydown',
        handleRegenerateShortcut
      );
    };
  }, []);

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
    idRef.current = null;
    chatRef.current = [];
    setShowHistory(false);
    window.speechSynthesis?.cancel();
  };

  const deleteChat = (id) => {
    setChats((all) => all.filter((c) => c.id !== id));

    if (id === currentId) {
      setCurrentId(null);
      idRef.current = null;
      chatRef.current = [];
    }
  };

  useEffect(() => {
    localStorage.setItem('ask.voice', voice ? 'on' : 'off');
  }, [voice]);

  useEffect(() => {
    localStorage.setItem('ask.auto', autoSend ? 'on' : 'off');
  }, [autoSend]);

  // Puts the start of a new AI answer at the top of the list, once per answer.
  const positionAnswer = () => {
    const list = listRef.current;
    if (!list?.clientHeight) return; // hidden or collapsed: try again on resize

    const last = list.querySelector(':scope > .iv-msg:last-of-type');
    const answer = last?.classList.contains('interviewer') ? last : null;

    // The CSS uses this to reserve room below a short answer.
    list.style.setProperty(
      '--iv-last-h',
      answer ? `${answer.getBoundingClientRect().height}px` : '100%'
    );

    if (!answer || !pinAnswerRef.current) return;
    pinAnswerRef.current = false;

    list.scrollTop +=
      answer.getBoundingClientRect().top - list.getBoundingClientRect().top;
  };

  useLayoutEffect(positionAnswer, [chat]);

  useEffect(() => {
    const observer = new ResizeObserver(positionAnswer);
    observer.observe(listRef.current);
    return () => observer.disconnect();
  }, []);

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

    // Read latest chat history.
// Send only the latest 10 messages to reduce request size.
const history = chatRef.current
  .slice(-10)
  .map(({ role, text }) => ({
    role: role === 'you' ? 'user' : role,
    text: text.slice(0, 4000),
  }));

    pushMessage({
      role: 'you',
      text: q,
    });

    // Keep local chat reference in sync immediately.
    chatRef.current = [
      ...chatRef.current,
      { role: 'you', text: q },
    ];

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
          style: `${styleText}

GENERAL ANSWER RULES:
- Answer only what the user asked.
- Use simple, clear English.
- Give a direct answer first, then explain.
- Use meaningful headings wherever helpful.
- Include practical examples when relevant.
- Never invent project experience or facts.
- Keep answers consistent with previous conversation context.
- For follow-up questions, answer the exact follow-up.
- Always put code inside properly formatted Markdown code blocks.
- Start code fences on a new line.
- Preserve code indentation and line breaks.

CATEGORY-SPECIFIC RULES:
- DSA: Always provide two complete JavaScript solutions: Brute Force and Optimized. Explain both line by line, include sample input/output, dry runs, time and space complexity, edge cases, and interview cross-questions.
- THEORY: Explain definition, how it works, important components, practical example, benefits, and limitations wherever relevant.
- SYSTEM DESIGN: Explain requirements, HLD architecture, components, request flow, database, caching, scaling, bottlenecks, and trade-offs. Include a Mermaid diagram when useful.
- DATABASE: Provide the SQL or MongoDB query first, followed by explanation, sample data/output, and optimization where relevant.
- SECURITY: Give practical security measures, implementation examples, common vulnerabilities, and prevention techniques.

FORMATTING:
- Do not unnecessarily restrict answers to 5 bullet points.
- Do not omit required solutions or explanations just to keep answers short.
- Keep answers focused on the question.
- Never intentionally truncate code examples.`,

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

      pinAnswerRef.current = true;
      pushMessage({
        role: 'ai',
        text: '',
        model,
        streaming: true,
      });

      chatRef.current = [
        ...chatRef.current,
        { role: 'ai', text: '', model, streaming: true },
      ];

      gotAnswer = true;

      const reader = res.body.getReader();
      const decoder = new TextDecoder();

      for (;;) {
        const { value, done } = await reader.read();

        if (done) break;

        answer += decoder.decode(value, { stream: true });

        updateLastMessage({ text: answer });
      }
      // Flush any remaining decoded characters.
answer += decoder.decode();

updateLastMessage({ text: answer });

      updateLastMessage({
        text: answer || '(empty answer)',
        streaming: false,
      });

      chatRef.current = chatRef.current.map((m, i) =>
        i === chatRef.current.length - 1
          ? { ...m, text: answer || '(empty answer)', streaming: false }
          : m
      );

      speak(answer, voice);
    } catch (err) {
      if (err.name === 'AbortError') {
        if (gotAnswer) {
          updateLastMessage({
            text: `${answer}\n\n*(stopped)*`,
            streaming: false,
          });

          chatRef.current = chatRef.current.map((m, i) =>
            i === chatRef.current.length - 1
              ? { ...m, text: `${answer}\n\n*(stopped)*`, streaming: false }
              : m
          );
        } else {
          dropLastMessage();
          chatRef.current = chatRef.current.slice(0, -1);
        }
      } else {
        setError(err.message);

        if (gotAnswer) {
          updateLastMessage({ streaming: false });

          chatRef.current = chatRef.current.map((m, i) =>
            i === chatRef.current.length - 1
              ? { ...m, streaming: false }
              : m
          );
        } else {
          dropLastMessage();
          chatRef.current = chatRef.current.slice(0, -1);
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

  // Regenerate the latest AI answer using the same question and history.
  const regenerate = () => {
    if (loadingRef.current) return;

    const messages = chatRef.current;

    if (!messages.length) {
      setError('No previous answer available.');
      return;
    }

    const aiIndex = messages.length - 1;

    if (messages[aiIndex]?.role !== 'ai') {
      setError('No previous AI answer available to regenerate.');
      return;
    }

    // Find the user question associated with the latest AI answer.
    let userIndex = -1;

    for (let i = aiIndex - 1; i >= 0; i--) {
      if (messages[i].role === 'you') {
        userIndex = i;
        break;
      }
    }

    if (userIndex === -1) {
      setError('Previous question not found.');
      return;
    }

    const previousQuestion = messages[userIndex].text;

    // Remove the previous question and its AI answer.
    const previousMessages = messages.slice(0, userIndex);

    // Update the refs immediately before calling send.
    chatRef.current = previousMessages;

    setChats((all) =>
      all.map((c) =>
        c.id === idRef.current
          ? {
              ...c,
              messages: previousMessages,
              updated: Date.now(),
            }
          : c
      )
    );

    setError('');

    // Generate the answer again.
    sendRef.current(previousQuestion);
  };

  const regenerateRef = useRef(regenerate);
  regenerateRef.current = regenerate;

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
                  pinAnswerRef.current = true;
                  setCurrentId(c.id);
                  idRef.current = c.id;
                  chatRef.current = c.messages || [];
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
                {i === chat.length - 1 && (
                  <button
                    className="ghost tiny"
                    onClick={regenerate}
                    disabled={loading}
                    title="Regenerate answer (⌘/Ctrl + Shift + G)"
                  >
                    ↻ Regenerate
                  </button>
                )}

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