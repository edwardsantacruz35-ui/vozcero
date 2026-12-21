const STORAGE_KEY = 'vozcero_web_history_v1';
const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

// DOM Elements
const modelSelect = document.getElementById('modelSelect');
const langSelect = document.getElementById('langSelect');
const statusPill = document.getElementById('statusPill');
const statusText = document.getElementById('statusText');

const recordBtn = document.getElementById('recordBtn');
const recordIcon = document.getElementById('recordIcon');
const recordLabel = document.getElementById('recordLabel');
const recordTimer = document.getElementById('recordTimer');

const dropzone = document.getElementById('dropzone');
const fileInput = document.getElementById('fileInput');
const progressWrap = document.getElementById('progressWrap');
const progressLabel = document.getElementById('progressLabel');
const progressPct = document.getElementById('progressPct');
const progressBar = document.getElementById('progressBar');
const progressSub = document.getElementById('progressSub');
const queueWrap = document.getElementById('queueWrap');
const queueText = document.getElementById('queueText');

const activeTitle = document.getElementById('activeTitle');
const activeMeta = document.getElementById('activeMeta');
const resultBox = document.getElementById('resultBox');
const toggleTimestampsBtn = document.getElementById('toggleTimestampsBtn');
const copyBtn = document.getElementById('copyBtn');
const shareBtn = document.getElementById('shareBtn');
const dlTxtBtn = document.getElementById('dlTxtBtn');
const dlSrtBtn = document.getElementById('dlSrtBtn');

const searchInput = document.getElementById('searchInput');
const clearHistoryBtn = document.getElementById('clearHistoryBtn');
const historyList = document.getElementById('historyList');
const installBtn = document.getElementById('installBtn');
const toastEl = document.getElementById('toast');

// Default model: tiny on mobile (fast + low RAM), base on desktop
modelSelect.value = isMobile ? 'tiny' : 'base';

// Show native Web Share button if supported (Android/iOS)
if (navigator.share) {
  shareBtn.classList.remove('hidden');
}

// App State
let history = loadHistory();
let activeRecord = history[0] || null;
let showTimestamps = false;
let jobQueue = [];
let isProcessing = false;
let fileProgressMap = new Map();

// Recording State
let mediaRecorder = null;
let recStream = null;
let recChunks = [];
let recInterval = null;
let recSeconds = 0;

// Web Worker
const worker = new Worker('./worker.js', { type: 'module' });

worker.addEventListener('message', (event) => {
  const msg = event.data;

  if (msg.type === 'status') {
    if (msg.stage === 'loading_model') {
      setStatus(`Cargando ${msg.model}...`, 'busy');
      progressWrap.classList.remove('hidden');
      progressLabel.textContent = `Descargando / cargando modelo ${msg.model}...`;
      progressBar.classList.remove('indeterminate');
    } else if (msg.stage === 'transcribing') {
      setStatus(`Transcribiendo...`, 'busy');
      progressWrap.classList.remove('hidden');
      progressLabel.textContent = `Transcribiendo: ${msg.filename}`;
      progressPct.textContent = 'IA activa';
      progressBar.style.width = '';
      progressBar.classList.add('indeterminate');
      progressSub.textContent = 'Procesando audio localmente en tu dispositivo...';
    }
  } else if (msg.type === 'progress') {
    if (msg.file && typeof msg.progress === 'number') {
      fileProgressMap.set(msg.file, { loaded: msg.loaded || 0, total: msg.total || 0, pct: msg.progress });
      let totalLoaded = 0;
      let totalSize = 0;
      for (const v of fileProgressMap.values()) {
        totalLoaded += v.loaded;
        totalSize += v.total;
      }
      const overall = totalSize > 0 ? Math.min(100, Math.round((totalLoaded / totalSize) * 100)) : Math.round(msg.progress);
      progressBar.classList.remove('indeterminate');
      progressBar.style.width = `${overall}%`;
      progressPct.textContent = `${overall}%`;
      if (totalSize > 0) {
        const mbDone = (totalLoaded / 1048576).toFixed(1);
        const mbAll = (totalSize / 1048576).toFixed(1);
        progressSub.textContent = `Descargando modelo (${mbDone} / ${mbAll} MB) — solo la primera vez.`;
      }
    }
  } else if (msg.type === 'model_ready') {
    fileProgressMap.clear();
  } else if (msg.type === 'result') {
    const rec = msg.record;
    history.unshift(rec);
    saveHistory();
    activeRecord = rec;
    renderActive();
    renderHistory();
    showToast(`Listo en ${rec.processing_time}s`);
    finishCurrentJob();
  } else if (msg.type === 'error') {
    setStatus('Error', 'error');
    showToast(`Error: ${msg.message}`);
    finishCurrentJob();
  }
});

// --- Audio Decoding (Desktop + Android + iOS Safari .ogg/.opus fallback) ---
async function resampleTo16kMono(audioBuffer) {
  const targetRate = 16000;
  const targetLength = Math.ceil(audioBuffer.duration * targetRate);
  const offlineCtx = new OfflineAudioContext(1, targetLength, targetRate);
  const source = offlineCtx.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(offlineCtx.destination);
  source.start(0);
  const rendered = await offlineCtx.startRendering();
  return {
    samples: rendered.getChannelData(0),
    duration: audioBuffer.duration,
  };
}

async function decodeOggOpusFallback(arrayBuffer) {
  const { OggOpusDecoder } = await import('https://cdn.jsdelivr.net/npm/ogg-opus-decoder@1.6.13/+esm');
  const decoder = new OggOpusDecoder();
  await decoder.ready;
  const { channelData, sampleRate } = await decoder.decodeFile(new Uint8Array(arrayBuffer));
  decoder.free();

  if (!channelData || channelData.length === 0) {
    throw new Error('No se pudo decodificar el audio Opus.');
  }

  // Mix down to mono
  const len = channelData[0].length;
  const mono = new Float32Array(len);
  const numCh = channelData.length;
  for (let i = 0; i < len; i++) {
    let sum = 0;
    for (let ch = 0; ch < numCh; ch++) sum += channelData[ch][i];
    mono[i] = sum / numCh;
  }

  // Create AudioBuffer and resample to 16kHz
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx();
  const buf = ctx.createBuffer(1, len, sampleRate);
  buf.copyToChannel(mono, 0);
  const res = await resampleTo16kMono(buf);
  await ctx.close();
  return res;
}

async function decodeFileTo16kFloat32(file) {
  const arrayBuffer = await file.arrayBuffer();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer.slice(0));
    const res = await resampleTo16kMono(audioBuffer);
    await ctx.close();
    return res;
  } catch (nativeErr) {
    await ctx.close();
    const ext = (file.name || '').toLowerCase();
    if (ext.endsWith('.ogg') || ext.endsWith('.opus') || file.type.includes('ogg') || file.type.includes('opus')) {
      return await decodeOggOpusFallback(arrayBuffer);
    }
    throw new Error('Formato de audio no compatible en este navegador. Prueba .mp3, .m4a, .wav o .ogg.');
  }
}

// --- Queue Management ---
function enqueueFiles(files) {
  const list = Array.from(files || []);
  if (!list.length) return;

  for (const file of list) {
    jobQueue.push({
      id: Math.random().toString(36).slice(2, 10) + Date.now().toString(36),
      file,
      model: modelSelect.value,
      language: langSelect.value,
    });
  }
  updateQueueUI();
  if (!isProcessing) {
    processNextJob();
  }
}

async function processNextJob() {
  if (jobQueue.length === 0) {
    isProcessing = false;
    progressWrap.classList.add('hidden');
    progressBar.classList.remove('indeterminate');
    setStatus('Listo', 'idle');
    updateQueueUI();
    return;
  }

  isProcessing = true;
  const job = jobQueue.shift();
  updateQueueUI();

  try {
    setStatus('Decodificando audio...', 'busy');
    progressWrap.classList.remove('hidden');
    progressLabel.textContent = `Leyendo: ${job.file.name}`;
    progressPct.textContent = '...';
    progressBar.classList.add('indeterminate');
    progressSub.textContent = 'Convirtiendo audio a 16 kHz localmente...';

    const { samples, duration } = await decodeFileTo16kFloat32(job.file);

    worker.postMessage(
      {
        type: 'transcribe',
        id: job.id,
        audio: samples,
        duration,
        filename: job.file.name,
        model: job.model,
        language: job.language,
      },
      [samples.buffer]
    );
  } catch (err) {
    setStatus('Error', 'error');
    showToast(err?.message || 'Error al leer el audio');
    finishCurrentJob();
  }
}

function finishCurrentJob() {
  isProcessing = false;
  processNextJob();
}

function updateQueueUI() {
  if (jobQueue.length > 0) {
    queueWrap.classList.remove('hidden');
    queueText.textContent = `En cola: ${jobQueue.length} archivo(s) esperando`;
  } else {
    queueWrap.classList.add('hidden');
  }
}

// --- Microphone Recording (Mobile + Desktop) ---
function pickRecorderMime() {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];
  for (const mime of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

async function toggleRecording() {
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    mediaRecorder.stop();
    return;
  }

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast('Tu navegador no permite grabar micrófono aquí (requiere HTTPS).');
    return;
  }

  try {
    recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mimeType = pickRecorderMime();
    mediaRecorder = mimeType ? new MediaRecorder(recStream, { mimeType }) : new MediaRecorder(recStream);
    recChunks = [];
    recSeconds = 0;

    mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) recChunks.push(e.data);
    };

    mediaRecorder.onstop = () => {
      clearInterval(recInterval);
      recStream.getTracks().forEach((t) => t.stop());
      recordBtn.classList.remove('recording');
      recordIcon.textContent = '🎙️';
      recordLabel.textContent = 'Grabar nota de voz';
      recordTimer.textContent = '';

      const actualMime = mediaRecorder.mimeType || mimeType || 'audio/webm';
      const ext = actualMime.includes('mp4') ? 'm4a' : actualMime.includes('ogg') ? 'ogg' : 'webm';
      const ts = new Date().toLocaleTimeString('es', { hour12: false }).replace(/:/g, '-');
      const blob = new Blob(recChunks, { type: actualMime });
      const file = new File([blob], `Nota_de_voz_${ts}.${ext}`, { type: actualMime });
      enqueueFiles([file]);
    };

    mediaRecorder.start();
    recordBtn.classList.add('recording');
    recordIcon.textContent = '⏹️';
    recordLabel.textContent = 'Detener y transcribir';
    recordTimer.textContent = '00:00';
    recInterval = setInterval(() => {
      recSeconds++;
      const m = String(Math.floor(recSeconds / 60)).padStart(2, '0');
      const s = String(recSeconds % 60).padStart(2, '0');
      recordTimer.textContent = `${m}:${s}`;
    }, 1000);
  } catch (err) {
    showToast('Permiso de micrófono denegado o no disponible.');
  }
}

recordBtn.addEventListener('click', toggleRecording);

// --- Dropzone & File Input ---
dropzone.addEventListener('click', () => fileInput.click());
dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    fileInput.click();
  }
});
fileInput.addEventListener('change', (e) => {
  enqueueFiles(e.target.files);
  fileInput.value = '';
});
dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('dragover');
});
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  enqueueFiles(e.dataTransfer.files);
});

// --- Rendering & Export ---
function formatTimeShort(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function formatSrtTime(sec) {
  const ms = Math.round((sec - Math.floor(sec)) * 1000);
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function renderActive() {
  if (!activeRecord) {
    activeTitle.textContent = 'Tu transcripción aparecerá aquí';
    activeMeta.textContent = 'Graba o selecciona un audio para comenzar.';
    resultBox.textContent = 'Aún no hay una transcripción seleccionada.';
    return;
  }

  activeTitle.textContent = activeRecord.filename;
  activeMeta.textContent = `Modelo: ${activeRecord.model} · Idioma: ${activeRecord.language} · Duración: ${activeRecord.duration}s · En ${activeRecord.processing_time}s`;

  if (showTimestamps && activeRecord.segments && activeRecord.segments.length > 0) {
    resultBox.innerHTML = activeRecord.segments
      .map(
        (seg) =>
          `<div class="seg-line"><span class="seg-time">[${formatTimeShort(seg.start)} → ${formatTimeShort(seg.end)}]</span>${escapeHtml(seg.text)}</div>`
      )
      .join('');
  } else {
    resultBox.textContent = activeRecord.text || '(No se detectó voz en el audio)';
  }
}

function renderHistory() {
  const q = (searchInput.value || '').trim().toLowerCase();
  const filtered = q
    ? history.filter(
        (h) =>
          (h.filename || '').toLowerCase().includes(q) ||
          (h.text || '').toLowerCase().includes(q)
      )
    : history;

  if (!filtered.length) {
    historyList.innerHTML = `<div class="subtext">${q ? 'Sin resultados para tu búsqueda.' : 'Sin transcripciones todavía.'}</div>`;
    return;
  }

  historyList.innerHTML = '';
  for (const item of filtered) {
    const div = document.createElement('div');
    div.className = `history-item${activeRecord && activeRecord.id === item.id ? ' active' : ''}`;
    const preview = (item.text || '').slice(0, 75) + ((item.text || '').length > 75 ? '…' : '');
    const dateStr = new Date(item.created_at).toLocaleString('es', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });

    div.innerHTML = `
      <div class="file-meta">
        <div class="file-name">${escapeHtml(item.filename)}</div>
        <div class="file-info">${dateStr} · ${item.model} · ${item.duration}s</div>
        <div class="file-info">${escapeHtml(preview)}</div>
      </div>
      <button class="btn btn-ghost del-btn" type="button" title="Eliminar">✕</button>
    `;

    div.addEventListener('click', (e) => {
      if (e.target.closest('.del-btn')) return;
      activeRecord = item;
      renderActive();
      renderHistory();
      if (window.innerWidth <= 920) {
        resultBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });

    div.querySelector('.del-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      history = history.filter((h) => h.id !== item.id);
      if (activeRecord && activeRecord.id === item.id) {
        activeRecord = history[0] || null;
      }
      saveHistory();
      renderActive();
      renderHistory();
    });

    historyList.appendChild(div);
  }
}

toggleTimestampsBtn.addEventListener('click', () => {
  showTimestamps = !showTimestamps;
  toggleTimestampsBtn.textContent = `Tiempos: ${showTimestamps ? 'ON' : 'OFF'}`;
  renderActive();
});

copyBtn.addEventListener('click', async () => {
  if (!activeRecord || !activeRecord.text) return showToast('No hay texto para copiar.');
  try {
    await navigator.clipboard.writeText(activeRecord.text);
    showToast('Texto copiado al portapapeles');
  } catch {
    showToast('No se pudo copiar automáticamente.');
  }
});

shareBtn.addEventListener('click', async () => {
  if (!activeRecord || !activeRecord.text) return showToast('No hay texto para compartir.');
  try {
    await navigator.share({
      title: `Transcripción: ${activeRecord.filename}`,
      text: activeRecord.text,
    });
  } catch (_) {}
});

function downloadText(content, filename) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

dlTxtBtn.addEventListener('click', () => {
  if (!activeRecord || !activeRecord.text) return showToast('No hay texto para descargar.');
  const base = activeRecord.filename.replace(/\.[^.]+$/, '');
  downloadText(activeRecord.text, `${base}.txt`);
});

dlSrtBtn.addEventListener('click', () => {
  if (!activeRecord) return showToast('No hay transcripción seleccionada.');
  const segs = activeRecord.segments && activeRecord.segments.length
    ? activeRecord.segments
    : [{ start: 0, end: activeRecord.duration || 5, text: activeRecord.text || '' }];
  const srt = segs
    .map((s, idx) => `${idx + 1}\n${formatSrtTime(s.start)} --> ${formatSrtTime(s.end)}\n${s.text}\n`)
    .join('\n');
  const base = activeRecord.filename.replace(/\.[^.]+$/, '');
  downloadText(srt, `${base}.srt`);
});

searchInput.addEventListener('input', renderHistory);

clearHistoryBtn.addEventListener('click', () => {
  if (!history.length) return;
  if (!confirm('¿Borrar todo tu historial privado de este navegador?')) return;
  history = [];
  activeRecord = null;
  saveHistory();
  renderActive();
  renderHistory();
  showToast('Historial borrado');
});

// --- Persistence & Helpers ---
function loadHistory() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
  } catch {
    return [];
  }
}

function saveHistory() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(history.slice(0, 80)));
  } catch (_) {}
}

function setStatus(text, state) {
  statusText.textContent = text;
  statusPill.classList.remove('busy', 'error');
  if (state === 'busy') statusPill.classList.add('busy');
  if (state === 'error') statusPill.classList.add('error');
}

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toastEl.classList.remove('show'), 2800);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// --- PWA Service Worker & Install Prompt ---
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  installBtn.classList.remove('hidden');
});

installBtn.addEventListener('click', async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  installBtn.classList.add('hidden');
});

// Initial render
renderActive();
renderHistory();
