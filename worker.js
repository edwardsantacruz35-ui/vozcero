import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1';

// Always load models from Hugging Face Hub and cache in browser Cache API
env.allowLocalModels = false;
env.useBrowserCache = true;

const MODEL_MAP = {
  tiny: 'onnx-community/whisper-tiny',
  base: 'onnx-community/whisper-base',
  small: 'onnx-community/whisper-small',
};

let currentModelKey = null;
let transcriber = null;

async function getTranscriber(modelKey) {
  const key = MODEL_MAP[modelKey] ? modelKey : 'tiny';
  if (transcriber && currentModelKey === key) {
    return transcriber;
  }

  // Free previous pipeline if switching models (helps mobile RAM)
  if (transcriber && typeof transcriber.dispose === 'function') {
    try {
      await transcriber.dispose();
    } catch (_) {}
    transcriber = null;
  }

  const repo = MODEL_MAP[key];
  self.postMessage({ type: 'status', stage: 'loading_model', model: key });

  transcriber = await pipeline('automatic-speech-recognition', repo, {
    dtype: 'q8',
    device: 'wasm',
    progress_callback: (info) => {
      if (info.status === 'progress' || info.status === 'initiate' || info.status === 'done') {
        self.postMessage({
          type: 'progress',
          file: info.file || '',
          status: info.status,
          progress: typeof info.progress === 'number' ? info.progress : null,
          loaded: info.loaded || 0,
          total: info.total || 0,
        });
      }
    },
  });

  currentModelKey = key;
  self.postMessage({ type: 'model_ready', model: key });
  return transcriber;
}

self.addEventListener('message', async (event) => {
  const { type, id, audio, model, language, filename, duration } = event.data;

  if (type === 'preload') {
    try {
      await getTranscriber(model);
    } catch (err) {
      self.postMessage({ type: 'error', id: null, message: err?.message || String(err) });
    }
    return;
  }

  if (type === 'transcribe') {
    const start = performance.now();
    try {
      const pipe = await getTranscriber(model);
      self.postMessage({ type: 'status', stage: 'transcribing', filename, model });

      const options = {
        chunk_length_s: 30,
        stride_length_s: 5,
        task: 'transcribe',
        return_timestamps: true,
      };
      if (language && language !== 'auto') {
        options.language = language;
      }

      const output = await pipe(audio, options);
      const elapsed = Number(((performance.now() - start) / 1000).toFixed(2));

      const chunks = Array.isArray(output.chunks) ? output.chunks : [];
      const segments = chunks
        .map((c) => {
          const ts = Array.isArray(c.timestamp) ? c.timestamp : [0, 0];
          const s = typeof ts[0] === 'number' ? Number(ts[0].toFixed(2)) : 0;
          const e = typeof ts[1] === 'number' ? Number(ts[1].toFixed(2)) : Math.max(s + 1, duration || s + 1);
          return { start: s, end: e, text: (c.text || '').trim() };
        })
        .filter((seg) => seg.text.length > 0);

      const fullText = (output.text || segments.map((s) => s.text).join(' ')).trim();

      self.postMessage({
        type: 'result',
        id,
        record: {
          id,
          filename,
          model,
          language: language || 'auto',
          duration: Number((duration || 0).toFixed(2)),
          processing_time: elapsed,
          text: fullText,
          segments,
          created_at: new Date().toISOString(),
        },
      });
    } catch (err) {
      self.postMessage({
        type: 'error',
        id,
        filename,
        message: err?.message || String(err),
      });
    }
  }
});
