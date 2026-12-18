import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Cross-origin isolation lets the offline speech model use several CPU threads (much faster).
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
};

// Ship the ONNX runtime (used by the offline Whisper model) with the app instead of loading it from a CDN.
function copyOnnxRuntime() {
  return {
    name: 'copy-onnx-runtime',
    buildStart() {
      const from = path.join(root, 'node_modules', 'onnxruntime-web', 'dist');
      const to = path.join(root, 'client', 'public', 'ort');
      fs.mkdirSync(to, { recursive: true });
      for (const f of ['ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm']) {
        fs.copyFileSync(path.join(from, f), path.join(to, f));
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  // Read PORT from the project's .env so the proxy always points at the real API port.
  const env = { ...loadEnv(mode, root, ''), ...process.env };
  const apiPort = env.PORT || 5000;

  return {
    plugins: [react(), copyOnnxRuntime()],
    base: './',
    worker: { format: 'es' },
    optimizeDeps: { exclude: ['@huggingface/transformers'] },
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      headers: isolationHeaders,
      proxy: { '/api': `http://127.0.0.1:${apiPort}` },
    },
  };
});
