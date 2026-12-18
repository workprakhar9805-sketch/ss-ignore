import { useEffect, useRef, useState } from 'react';
import { addPiece } from './transcript.js';
import useTranscriber, { getMic, getSpeakerStream, listAudioInputs, setKey, setEngine } from './useTranscriber.js';

const MODELS = [
  { id: 'Xenova/whisper-tiny', label: 'Tiny: fastest, ~40 MB, less accurate' },
  { id: 'Xenova/whisper-base', label: 'Base: balanced, ~80 MB (recommended)' },
  { id: 'Xenova/whisper-small', label: 'Small: most accurate, ~250 MB, slower' },
];

function Settings({ onClose }) {
  const [st, setSt] = useState(null);
  const [show, setShow] = useState(false);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    window.popup?.getSettings?.().then((v) => setSt(v || { engine: 'local', model: 'Xenova/whisper-base', language: '', openaiKey: '' }));
  }, []);

  if (!st) return null;
  const update = (patch) => setSt({ ...st, ...patch });

  const save = async () => {
    const v = { engine: st.engine, model: st.model, language: st.language, openaiKey: (st.openaiKey || '').trim() };
    await window.popup?.saveSettings?.(v);
    setKey(v.openaiKey);
    setEngine({ name: v.engine, model: v.model, language: v.language });
    if (v.engine === 'openai') {
      setMsg('Checking key…');
      try {
        const r = await (await fetch('/api/key-check', { headers: { 'X-OpenAI-Key': v.openaiKey } })).json();
        setMsg((r.ok ? '✅ ' : '❌ ') + r.message);
      } catch {
        setMsg('❌ Could not reach the app server.');
      }
    } else {
      setMsg('✅ Saved. The speech model downloads the first time you press Mic or Speaker.');
    }
  };

  return (
    <div className="settings">
      <div className="settings-head">
        <b>⚙ Settings</b>
        <button className="ghost" onClick={onClose}>Close</button>
      </div>

      <label>Speech to text engine</label>
      <div className="row radios">
        <label><input type="radio" checked={st.engine === 'local'} onChange={() => update({ engine: 'local' })} /> Offline Whisper (free)</label>
        <label><input type="radio" checked={st.engine === 'openai'} onChange={() => update({ engine: 'openai' })} /> OpenAI (key + credits)</label>
      </div>

      {st.engine === 'local' ? (
        <>
          <label htmlFor="model">Model</label>
          <select id="model" value={st.model} onChange={(e) => update({ model: e.target.value })}>
            {MODELS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
          <label htmlFor="lang">Language (blank = detect automatically; e.g. en, hi)</label>
          <input id="lang" value={st.language} onChange={(e) => update({ language: e.target.value })} placeholder="auto" />
        </>
      ) : (
        <>
          <label htmlFor="key">OpenAI API key</label>
          <div className="row">
            <input
              id="key"
              type={show ? 'text' : 'password'}
              value={st.openaiKey}
              onChange={(e) => update({ openaiKey: e.target.value })}
              placeholder={st.hasEnvKey ? 'Using the key from .env' : 'sk-...'}
              autoComplete="off"
              spellCheck={false}
            />
            <button className="ghost" onClick={() => setShow(!show)}>{show ? 'Hide' : 'Show'}</button>
          </div>
        </>
      )}

      <div className="row">
        <button onClick={save}>Save</button>
      </div>
      {msg && <p className="settings-msg">{msg}</p>}
      <p className="muted">Saved only on this computer.</p>

      <label>Keyboard shortcuts (work from any app)</label>
      <table className="keys">
        <tbody>
          {SHORTCUT_HELP.map(([k, what]) => (
            <tr key={k}><td><kbd>{k}</kbd></td><td>{what}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const IS_MAC = (window.popup?.platform || navigator.platform || '').toLowerCase().startsWith('darwin')
  || /mac/i.test(navigator.platform || '');
const KEY = (n) => (IS_MAC ? `⌥⌘${n}` : `Ctrl+Alt+${n}`);
export const SHORTCUT_HELP = [
  [KEY(1), 'Mic on/off'],
  [KEY(2), 'Speaker on/off'],
  [KEY(3), 'SS (screen to text)'],
  [IS_MAC ? '⇧⌘H' : 'Ctrl+Shift+H', 'Show / hide'],
  [KEY('M'), 'Minimize'],
  [KEY('Q'), 'Close the app'],
];

function Meter({ t }) {
  if (!t.active) return null;
  const hearing = t.silentFor < 2;
  return (
    <div className="meter" title={hearing ? 'Hearing audio' : 'Silent'}>
      <div className="meter-fill" style={{ width: `${Math.round(t.level * 100)}%` }} />
      <span>{hearing ? 'hearing audio' : `silent ${t.silentFor}s`}{t.status ? ` · ${t.status}` : ''}</span>
    </div>
  );
}

export default function App() {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [inputs, setInputs] = useState([]);
  const [speakerSource, setSpeakerSource] = useState(localStorage.getItem('speakerSource') || 'system');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const box = useRef(null);

  // Load saved settings. Offline Whisper needs no setup; OpenAI needs a key.
  useEffect(() => {
    window.popup?.getSettings?.().then((st) => {
      if (!st) return;
      setKey(st.openaiKey || '');
      setEngine({ name: st.engine || 'local', model: st.model, language: st.language });
      if (st.engine === 'openai' && !st.openaiKey && !st.hasEnvKey) setSettingsOpen(true);
    });
  }, []);

  // Adds text to the transcript: continuing speech joins the current paragraph,
  // a real pause or another source starts a new one.
  const append = (label) => (t, meta) =>
    setText((prev) => addPiece(prev, { label, piece: t, continues: Boolean(meta?.continues) }));

  const mic = useTranscriber(append('🎤'), setError);
  const speaker = useTranscriber(append('🔊'), setError);

  const refreshInputs = () => listAudioInputs().then(setInputs).catch(() => {});
  useEffect(() => {
    refreshInputs();
    navigator.mediaDevices.addEventListener?.('devicechange', refreshInputs);
    return () => navigator.mediaDevices.removeEventListener?.('devicechange', refreshInputs);
  }, []);

  useEffect(() => { localStorage.setItem('speakerSource', speakerSource); }, [speakerSource]);

  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);

  const takeScreenshot = async () => {
    if (!window.popup?.captureScreenText) return setError('SS only works inside the popup app.');
    setBusy(true);
    setError('');
    try {
      const perm = await window.popup.checkScreenAccess?.();
      if (perm && !perm.ok) throw new Error(perm.message);
      const result = await window.popup.captureScreenText();
      append('📸')(result || '(no text found on screen)');
    } catch (err) {
      setError(err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    } finally {
      setBusy(false);
    }
  };

  const toggleMic = () => (mic.active ? mic.stop() : mic.start(getMic).then(refreshInputs));
  const toggleSpeaker = () => (speaker.active ? speaker.stop() : speaker.start(getSpeakerStream(speakerSource)));

  // Global shortcuts from the main process. A ref keeps the latest handlers (fresh state).
  const actions = useRef({});
  actions.current = { mic: toggleMic, speaker: toggleSpeaker, ss: () => !busy && takeScreenshot() };
  useEffect(() => window.popup?.onShortcut?.((a) => actions.current[a]?.()), []);

  const speakerSilentHint = speaker.active && speaker.silentFor >= 8;
  const hasBlackHole = inputs.some((d) => /blackhole/i.test(d.label));

  return (
    <div className="app">
      <div className="buttons">
        <button
          className={mic.active ? 'live' : ''}
          onClick={toggleMic}
          title={`Turn what you say into text (${KEY(1)})`}
        >
          🎤 {mic.active ? 'Stop' : 'Mic'} <kbd>{KEY(1)}</kbd>
        </button>
        <button
          className={speaker.active ? 'live' : ''}
          onClick={toggleSpeaker}
          title={`Turn system audio into text (${KEY(2)})`}
        >
          🔊 {speaker.active ? 'Stop' : 'Speaker'} <kbd>{KEY(2)}</kbd>
        </button>
        <button onClick={takeScreenshot} disabled={busy} title={`Screenshot the screen and read its text (${KEY(3)})`}>
          📸 {busy ? 'Reading…' : 'SS'} <kbd>{KEY(3)}</kbd>
        </button>
      </div>

      <div className="source">
        <label htmlFor="src">Speaker listens to</label>
        <select
          id="src"
          value={speakerSource}
          disabled={speaker.active}
          onChange={(e) => setSpeakerSource(e.target.value)}
          onFocus={refreshInputs}
        >
          <option value="system">System audio (built-in)</option>
          {inputs.map((d) => (
            <option key={d.deviceId} value={d.deviceId}>{d.label || 'Audio input'}</option>
          ))}
        </select>
      </div>

      {mic.active && <div className="meter-row">🎤 <Meter t={mic} /></div>}
      {speaker.active && <div className="meter-row">🔊 <Meter t={speaker} /></div>}

      {speakerSilentHint && (
        <p className="hint">
          No sound is reaching Speaker. Make sure something is playing.{' '}
          {speakerSource === 'system'
            ? hasBlackHole
              ? 'If it stays silent, stop, choose "BlackHole 2ch" above, and start again.'
              : 'If it stays silent, set up BlackHole (README, "Speaker on macOS") and choose it above.'
            : 'Check that your Mac output is the Multi-Output Device that includes BlackHole.'}
        </p>
      )}

      {settingsOpen && <Settings onClose={() => setSettingsOpen(false)} />}

      <textarea
        ref={box}
        className="output"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Text from the mic, speaker and screenshots appears here…"
      />

      {error && <p className="error" onClick={() => setError('')}>{error}</p>}

      <div className="footer">
        <button className="ghost gear" onClick={() => setSettingsOpen(!settingsOpen)} title="Settings and keyboard shortcuts">⚙</button>
        <span className="muted keys-hint">{KEY('M')} minimize · {KEY('Q')} close</span>
        <button className="ghost" onClick={() => navigator.clipboard.writeText(text)} disabled={!text}>Copy</button>
        <button className="ghost" onClick={() => setText('')} disabled={!text}>Clear</button>
      </div>
    </div>
  );
}
