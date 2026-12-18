// Offline speech-to-text with Whisper, running in a background thread (no API key, no cost).
// The model is downloaded from Hugging Face on first use and then cached on this computer.
import { pipeline, env } from '@huggingface/transformers';

// Use the ONNX runtime files shipped with the app instead of a CDN.
env.backends.onnx.wasm.wasmPaths = {
  mjs: new URL('./ort/ort-wasm-simd-threaded.asyncify.mjs', self.location.origin + '/').href,
  wasm: new URL('./ort/ort-wasm-simd-threaded.asyncify.wasm', self.location.origin + '/').href,
};
env.allowLocalModels = false;

let asr = null;
let loadingModel = null;

async function load(model) {
  if (asr && loadingModel === model) return asr;
  loadingModel = model;
  const files = {};
  asr = await pipeline('automatic-speech-recognition', model, {
    dtype: 'q8',
    device: 'wasm',
    progress_callback: (p) => {
      if (p.status === 'progress' && p.total) {
        files[p.file] = { loaded: p.loaded, total: p.total };
        const all = Object.values(files);
        const pct = Math.round((all.reduce((a, f) => a + f.loaded, 0) / all.reduce((a, f) => a + f.total, 0)) * 100);
        self.postMessage({ type: 'progress', pct });
      }
    },
  });
  self.postMessage({ type: 'loaded', model });
  return asr;
}

self.onmessage = async ({ data }) => {
  const { id, audio, model, language } = data;
  try {
    const run = await load(model);
    const out = await run(audio, {
      task: 'transcribe',
      ...(language ? { language } : {}),
      chunk_length_s: 30,
    });
    self.postMessage({ type: 'result', id, text: (out.text || '').trim() });
  } catch (err) {
    asr = null;
    let error = err?.message || String(err);
    if (/fetch|network/i.test(error)) {
      error = 'could not download the speech model. The first use needs internet (huggingface.co); after that it works offline.';
    }
    self.postMessage({ type: 'error', id, error });
  }
};

self.postMessage({ type: 'ready' });
