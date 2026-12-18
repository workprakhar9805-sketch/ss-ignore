// Talks to whisper.worker.js. Decodes an audio clip to 16 kHz mono and returns the text.
let worker = null;
let nextId = 0;
const pending = new Map();
let progressListener = () => {};

export const onModelProgress = (fn) => { progressListener = fn; };

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./whisper.worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    if (data.type === 'progress') progressListener(`downloading speech model ${data.pct}% (first time only)`);
    else if (data.type === 'loaded') progressListener('');
    else if (data.type === 'result' || data.type === 'error') {
      const p = pending.get(data.id);
      pending.delete(data.id);
      if (!p) return;
      if (data.type === 'result') p.resolve(data.text);
      else p.reject(new Error(`Offline speech model: ${data.error}`));
    }
  };
  worker.onerror = (e) => {
    for (const p of pending.values()) p.reject(new Error(`Offline speech model crashed: ${e.message}`));
    pending.clear();
    worker = null;
  };
  return worker;
}

async function toMono16k(blob) {
  const ctx = new AudioContext({ sampleRate: 16000 });
  try {
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    if (buf.numberOfChannels === 1) return buf.getChannelData(0);
    const a = buf.getChannelData(0);
    const b = buf.getChannelData(1);
    const mono = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) mono[i] = (a[i] + b[i]) / 2;
    return mono;
  } finally {
    ctx.close();
  }
}

// Whisper sometimes "hears" these in silence or music; drop them.
const HALLUCINATIONS = /^(\[.*\]|\(.*\)|thank you\.?|thanks for watching!?|you|\.+|♪+)$/i;

export async function transcribeLocal(blob, { model, language } = {}) {
  const audio = await toMono16k(blob);
  const w = getWorker();
  const id = ++nextId;
  const text = await new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    w.postMessage({ id, audio, model, language }, [audio.buffer]);
  });
  return HALLUCINATIONS.test(text.trim()) ? '' : text;
}
