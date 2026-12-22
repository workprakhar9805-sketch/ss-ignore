
import { useRef, useState } from 'react';
import { transcribeLocal, onModelProgress } from './localWhisper.js';

// The OpenAI key saved in Settings.
let openaiKey = '';
export const setKey = (k) => {
  openaiKey = k || '';
};
const getKey = () => openaiKey;

// Speech engine configuration.
let engine = {
  name: 'local',
  model: 'Xenova/whisper-base',
  language: '',
};

export const setEngine = (e) => {
  engine = { ...engine, ...e };
};

// Default settings for Mic and Speaker.
const SOUND_LEVEL = 0.01;
const PAUSE_CUT_MS = 800;
const MAX_PIECE_MS = 20000;
const IDLE_RESET_MS = 10000;
const PARAGRAPH_GAP_MS = 2000;

export default function useTranscriber(onText, onError, options = {}) {
  const [active, setActive] = useState(false);
  const [level, setLevel] = useState(0);
  const [silentFor, setSilentFor] = useState(0);
  const [status, setStatus] = useState('');

  const state = useRef(null);

  // Allow individual transcriber instances to override defaults.
  const pauseCutMs = options.pauseCutMs || PAUSE_CUT_MS;
  const maxPieceMs = options.maxPieceMs || MAX_PIECE_MS;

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
      headers: {
        'Content-Type': 'audio/webm',
        'X-OpenAI-Key': getKey(),
      },
      body: blob,
    });

    const raw = await res.text();
    let data;

    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error(
        `Can't reach the API server (HTTP ${res.status}).`
      );
    }

    if (!res.ok) {
      throw new Error(
        data.error || `Transcription failed (HTTP ${res.status})`
      );
    }

    return data.text || '';
  };

  // Process transcription clips sequentially.
  const queue = useRef(Promise.resolve());

  const send = (blob, meta) => {
    queue.current = queue.current.then(async () => {
      setStatus(
        engine.name === 'local'
          ? 'transcribing on this computer…'
          : `sending ${Math.round(blob.size / 1024)} KB…`
      );

      onModelProgress((msg) => msg && setStatus(msg));

      try {
        const text =
          engine.name === 'local'
            ? await transcribeLocal(blob, {
                model: engine.model,
                language: engine.language,
              })
            : await sendOpenAI(blob);

        report(text, meta);
      } catch (err) {
        console.error('[transcribe]', err);
        setStatus('error');
        onError(err.message);
      }
    });
  };

  // Record one standalone audio clip at a time.
  const recordClip = () => {
    const s = state.current;
    if (!s) return;

    const chunks = [];

    const piece = {
      startedAt: Date.now(),
      firstSound: 0,
      lastSound: 0,
    };

    s.piece = piece;

    const rec = new MediaRecorder(s.stream, {
      mimeType: 'audio/webm',
    });

    rec.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };

    rec.onstop = () => {
      if (piece.firstSound) {
        const continues =
          Boolean(s.prevLastSound) &&
          piece.firstSound - s.prevLastSound < PARAGRAPH_GAP_MS;

        s.prevLastSound = piece.lastSound;

        send(
          new Blob(chunks, { type: 'audio/webm' }),
          { continues }
        );
      }

      if (state.current === s) {
        recordClip();
      }
    };

    rec.start();
    s.rec = rec;
  };

  // Detect pauses and decide when to finish the current clip.
  const maybeCut = (s, now, loud) => {
    const p = s.piece;

    if (!p || s.rec?.state !== 'recording') return;

    if (loud) {
      if (!p.firstSound) p.firstSound = now;
      p.lastSound = now;
    }

    const pausedLongEnough =
      p.firstSound &&
      now - p.lastSound >= s.pauseCutMs;

    const tooLong =
      p.firstSound &&
      now - p.startedAt >= s.maxPieceMs;

    const idleTooLong =
      !p.firstSound &&
      now - p.startedAt >= IDLE_RESET_MS;

    if (pausedLongEnough || tooLong || idleTooLong) {
      s.rec.stop();
    }
  };

  // Live audio level meter.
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

      for (const v of buf) {
        sum += v * v;
      }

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

      if (!stream.getAudioTracks().length) {
        throw new Error('No audio track was captured');
      }

      const audioOnly = new MediaStream(
        stream.getAudioTracks()
      );

      const s = {
        stream: audioOnly,
        source: stream,
        pauseCutMs,
        maxPieceMs,
      };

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

    if (s.rec?.state === 'recording') {
      s.rec.stop();
    }

    s.source.getTracks().forEach((t) => t.stop());

    setActive(false);
    setLevel(0);
    setSilentFor(0);
    setStatus('');
  };

  return {
    active,
    level,
    silentFor,
    status,
    start,
    stop,
  };
}

const check = async (fn) => {
  const r = await fn?.();

  if (r && !r.ok) {
    throw new Error(r.message);
  }
};

export const getMic = async () => {
  await check(window.popup?.checkMicAccess);

  return navigator.mediaDevices.getUserMedia({
    audio: true,
  });
};

// Lists audio input devices.
export const listAudioInputs = async () => {
  const devices =
    await navigator.mediaDevices.enumerateDevices();

  return devices.filter(
    (d) =>
      d.kind === 'audioinput' &&
      d.deviceId !== 'default' &&
      d.deviceId !== 'communications'
  );
};

// Speaker source: system loopback or an input device.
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

  let stream;

  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: true,
    });
  } catch (err) {
    throw new Error(
      `System audio capture failed: ${err.message}. Try the BlackHole option (see README).`
    );
  }

  const track = stream.getAudioTracks()[0];

  if (!track || track.readyState === 'ended') {
    stream.getTracks().forEach((t) => t.stop());

    throw new Error(
      'No system audio track. Pick "BlackHole 2ch" as the Speaker source instead (see README).'
    );
  }

  return stream;
};
