import { useRef, useState } from 'react';
import { transcribeLocal, onModelProgress } from './localWhisper.js';

// The OpenAI key saved in ⚙ Settings (kept in memory here, loaded by App on start).
let openaiKey = '';
export const setKey = (k) => { openaiKey = k || ''; };
const getKey = () => openaiKey;

// Speech engine: 'local' (offline Whisper, free, default) or 'openai' (needs key + credits).
let engine = { name: 'local', model: 'Xenova/whisper-base', language: '' };
export const setEngine = (e) => { engine = { ...engine, ...e }; };

// Speech is cut into pieces at natural pauses (not on a fixed timer), so sentences stay whole.
const SOUND_LEVEL = 0.01;   // RMS level that counts as sound
const PAUSE_CUT_MS = 800;   // a pause this long ends a piece of speech and sends it
const MAX_PIECE_MS = 20000; // never let one piece grow longer than this
const IDLE_RESET_MS = 10000; // restart the recorder during long silence (keeps files small)
const PARAGRAPH_GAP_MS = 2000; // a pause longer than this starts a new paragraph

// Records a MediaStream in short standalone clips and sends each one to /api/transcribe.
// Also measures the live audio level so the UI can show whether sound is arriving.
export default function useTranscriber(onText, onError) {
  const [active, setActive] = useState(false);
  const [level, setLevel] = useState(0);        // 0..1 live level for the meter
  const [silentFor, setSilentFor] = useState(0); // seconds without any sound
  const [status, setStatus] = useState('');      // e.g. "sending…", "got 12 words"
  const state = useRef(null);

  const report = (text, meta) => {
    if (text) {
      onText(text, meta);
      setStatus(`got ${text.split(/\s+/).length} words`);
    } else {
      setStatus('no speech in last clip');
    }
  };

  const sendOpenAI = async (blob) => {
    const res = await fetch('/api/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/webm', 'X-OpenAI-Key': getKey() },
      body: blob,
    });
    const raw = await res.text();
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error(`Can't reach the API server (HTTP ${res.status}).`);
    }
    if (!res.ok) throw new Error(data.error || `Transcription failed (HTTP ${res.status})`);
    return data.text || '';
  };

  // Clips are processed one at a time so the offline model never falls behind in parallel.
  const queue = useRef(Promise.resolve());
  const send = (blob, meta) => {
    queue.current = queue.current.then(async () => {
      setStatus(engine.name === 'local' ? 'transcribing on this computer…' : `sending ${Math.round(blob.size / 1024)} KB…`);
      onModelProgress((msg) => msg && setStatus(msg));
      try {
        const text = engine.name === 'local'
          ? await transcribeLocal(blob, { model: engine.model, language: engine.language })
          : await sendOpenAI(blob);
        report(text, meta);
      } catch (err) {
        console.error('[transcribe]', err);
        setStatus('error');
        onError(err.message);
      }
    });
  };

  // A fresh MediaRecorder per piece of speech, so every piece is a complete webm file.
  const recordClip = () => {
    const s = state.current;
    if (!s) return;
    const chunks = [];
    const piece = { startedAt: Date.now(), firstSound: 0, lastSound: 0 };
    s.piece = piece;
    const rec = new MediaRecorder(s.stream, { mimeType: 'audio/webm' });
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      if (piece.firstSound) {
        // Continue the same paragraph if this piece started soon after the previous one ended.
        const continues = Boolean(s.prevLastSound) && piece.firstSound - s.prevLastSound < PARAGRAPH_GAP_MS;
        s.prevLastSound = piece.lastSound;
        send(new Blob(chunks, { type: 'audio/webm' }), { continues });
      }
      if (state.current === s) recordClip();
    };
    rec.start();
    s.rec = rec;
  };

  // Decides when to cut: after a pause, at the max length, or to reset during long silence.
  const maybeCut = (s, now, loud) => {
    const p = s.piece;
    if (!p || s.rec?.state !== 'recording') return;
    if (loud) {
      if (!p.firstSound) p.firstSound = now;
      p.lastSound = now;
    }
    const pausedLongEnough = p.firstSound && now - p.lastSound >= PAUSE_CUT_MS;
    const tooLong = p.firstSound && now - p.startedAt >= MAX_PIECE_MS;
    const idleTooLong = !p.firstSound && now - p.startedAt >= IDLE_RESET_MS;
    if (pausedLongEnough || tooLong || idleTooLong) s.rec.stop();
  };

  // Live level meter using the Web Audio API (not connected to the speakers, so no echo).
  const startMeter = (s) => {
    s.ctx = new AudioContext();
    const src = s.ctx.createMediaStreamSource(s.stream);
    const analyser = s.ctx.createAnalyser();
    analyser.fftSize = 1024;
    src.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    let lastSound = Date.now();
    s.meter = setInterval(() => {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      const rms = Math.sqrt(sum / buf.length);
      const now = Date.now();
      const loud = rms >= SOUND_LEVEL;
      if (loud) lastSound = now;
      maybeCut(s, now, loud);
      setLevel(Math.min(1, rms * 8));
      setSilentFor(Math.floor((now - lastSound) / 1000));
    }, 50);
  };

  const start = async (getStream) => {
    if (state.current) return;
    try {
      const stream = await getStream();
      if (!stream.getAudioTracks().length) throw new Error('No audio track was captured');
      const audioOnly = new MediaStream(stream.getAudioTracks());
      const s = { stream: audioOnly, source: stream };
      state.current = s;
      audioOnly.getAudioTracks()[0].onended = () => stop();
      startMeter(s);
      setStatus('listening… text appears after each pause');
      setActive(true);
      recordClip();
    } catch (err) {
      onError(err.message || String(err));
    }
  };

  const stop = () => {
    const s = state.current;
    if (!s) return;
    state.current = null;
    clearInterval(s.meter);
    s.ctx?.close();
    if (s.rec?.state === 'recording') s.rec.stop(); // sends the last clip if it had sound
    s.source.getTracks().forEach((t) => t.stop());
    setActive(false);
    setLevel(0);
    setSilentFor(0);
    setStatus('');
  };

  return { active, level, silentFor, status, start, stop };
}

const check = async (fn) => {
  const r = await fn?.();
  if (r && !r.ok) throw new Error(r.message);
};

export const getMic = async () => {
  await check(window.popup?.checkMicAccess);
  return navigator.mediaDevices.getUserMedia({ audio: true });
};

// Lists audio inputs (e.g. "BlackHole 2ch") that the Speaker button can listen to instead of loopback.
export const listAudioInputs = async () => {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
};

// Speaker source: 'system' = built-in loopback capture, otherwise an input device id (e.g. BlackHole).
export const getSpeakerStream = (source) => async () => {
  if (source && source !== 'system') {
    await check(window.popup?.checkMicAccess);
    return navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: source },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
  }
  await check(window.popup?.checkScreenAccess);
  // Electron answers this with system ("loopback") audio. The video track is required by the API;
  // it is kept alive (unused) until Stop, because ending it early can end the audio capture too.
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  } catch (err) {
    throw new Error(`System audio capture failed: ${err.message}. Try the BlackHole option (see README).`);
  }
  const track = stream.getAudioTracks()[0];
  if (!track || track.readyState === 'ended') {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('No system audio track. Pick "BlackHole 2ch" as the Speaker source instead (see README).');
  }
  return stream;
};
