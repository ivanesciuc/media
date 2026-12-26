// Speech worker: holds the 16 kHz audio and the models, and answers the page's requests: split the
// audio into pieces (the energy curve and Silero VAD, segment.js), who speaks when (voices.js: a
// piece where the voice changes is split there, and each voice's reach across the hand-offs is
// traced), and, only in the language fallback (the voices can't be told apart), the language of each
// piece and the transcript of the kept language, with Whisper. The transcript goes out window by window: the words, and for
// the word review (?review=words) which of them Whisper was unsure about and other spellings for
// those. Nothing here waits for the user.
// On phones the page closes this worker now and then and starts a new one (the memory ONNX Runtime
// takes never shrinks while the worker lives), so the audio can be handed back and given again, and
// the language and transcript requests can cover just part of the video.
// Safari refuses a module script from a CDN inside an isolated worker (even with CORS and CORP
// headers), but not data: so Transformers.js is downloaded (a CORS request, which isolation allows)
// and imported from a blob of this page's own, and ONNX Runtime's engine comes from this site.
// This worker's own files load with the release of the page that started it (?v=<release>), like
// the page's (see index.html), so a worker never runs with files kept from an earlier release.
const V = new URL(import.meta.url).search;
const { speechRegions, vadRegions, allPieces } = await import('./segment.js' + V);
const { loadWhisper, lidPieces, packWindows, transcribeWindow, scoreWords, alternatives, loadVoice, voicePrints, loadVad, vadProbs } = await import('./asr-core.js' + V);
const { weakGroups } = await import('./analyze.js' + V);
const { findVoices } = await import('./voices.js' + V);
const TF = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';

// Transformers.js, downloaded when the model is first needed: a download that fails (a phone's
// connection) is tried twice more, and a last failure is answered as an error, not a dead worker.
let T = null, Tload = null, threads = 0;
// one download, also when two requests need it at once (the speech detector and a model)
function transformers() {
  if (T) return Promise.resolve(T);
  Tload ??= fetchTransformers().finally(() => { Tload = null; });
  return Tload;
}
async function fetchTransformers() {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(TF);
      if (!res.ok) throw new Error(`Load failed: Transformers.js (HTTP ${res.status})`);
      const mod = await import(URL.createObjectURL(new Blob([await res.blob()], { type: 'text/javascript' })));
      mod.env.allowLocalModels = false;
      mod.env.useBrowserCache = true;
      mod.env.backends.onnx.wasm.wasmPaths = new URL('../vendor/ort/', import.meta.url).href;
      // the page asks for one thread after repeated failures on a phone (much less memory)
      if (threads) mod.env.backends.onnx.wasm.numThreads = threads;
      T = mod;
      return T;
    } catch (e) {
      if (i >= 2) throw new Error(`Load failed: ${e?.message || e}`);
      await new Promise(r => setTimeout(r, 800 * (i + 1)));
    }
  }
}

let audio = null, seg = null, W = null, loading = null;
// voice prints made together (see voicePrints, asr-core.js)
const PRINT_BATCH = 1;
const cancelled = new Set();
const post = (type, data = {}) => self.postMessage({ type, ...data });
const Cancel = id => Object.assign(new Error('cancelled'), { cancelled: id });
const check = id => { if (cancelled.has(id)) throw Cancel(id); };

async function pickDevice(want) {
  if (want === 'wasm' || want === 'webgpu32') return { device: want, f16: false };
  // 'auto' and 'webgpu': the GPU when it has half precision, else the CPU
  try {
    const ad = await navigator.gpu?.requestAdapter();
    if (ad) return { device: 'webgpu', f16: ad.features.has('shader-f16') };
  } catch (e) { /* no WebGPU */ }
  return { device: 'wasm', f16: false };
}

function ensureModel(want = 'auto', size = 'small') {
  loading ??= (async () => {
    const { device, f16 } = await pickDevice(want);
    const files = new Map();
    const onProgress = p => {
      if (p.status === 'progress' && p.file) {
        files.set(p.file, { loaded: p.loaded, total: p.total });
        let l = 0, t = 0;
        for (const f of files.values()) { l += f.loaded || 0; t += f.total || 0; }
        post('download', { loaded: l, total: t });
      }
    };
    const t0 = performance.now();
    W = await loadWhisper(await transformers(), device, onProgress, f16, size);
    post('model', { device: W.device, seconds: (performance.now() - t0) / 1000 });
    return W;
  })();
  return loading;
}

// one request at a time, in order (the model must not load twice)
let chain = Promise.resolve(), audioJob = Promise.resolve();
self.onmessage = ({ data: m }) => {
  // splitting the audio doesn't wait behind a model download (the language fallback's Whisper), but
  // one video's audio waits for the one before it (they share the speech detector), and every other
  // job waits for the audio it works on;
  // a cancel must reach the job that is running now
  if (m.type === 'audio') { audioJob = audioJob.then(() => handle(m)); return; }
  if (m.type === 'cancel') { cancelled.add(m.id); return; }
  // the audio of the worker before this one, so its requests can go on here
  if (m.type === 'restore') { audio = m.audio; seg = m.seg; return; }
  if (m.type === 'threads') { threads = m.n; if (T) T.env.backends.onnx.wasm.numThreads = m.n; return; }
  chain = chain.then(() => audioJob).then(() => handle(m));
};

async function handle(m) {
  try {
    check(m.id);
    if (m.type === 'load') {
      // a failed load is answered by the request that needs the model, in a new worker
      await ensureModel(m.device, m.size).catch(() => {});
    } else if (m.type === 'give') {
      // the page is about to close this worker: the audio goes back (moved, not copied)
      const a = audio;
      audio = null;
      self.postMessage({ type: 'given', audio: a, seg }, a ? [a.buffer] : []);
    } else if (m.type === 'audio') {
      const a = audio = m.audio;
      const r = speechRegions(a);
      // the quiet speech the energy curve misses, from Silero (1.2 MB, about half a second a minute
      // of audio); if it can't load, the energy's pieces are enough to go on
      let vad = null;
      try {
        const TT = await transformers();
        check(m.id);
        const VM = await loadVad(TT);
        try { vad = vadRegions(await vadProbs(TT, VM, a, f => { check(m.id); post('progress', { stage: 'speech', id: m.id, f }); }), a.length / 16000); }
        finally { try { await VM.dispose(); } catch (e) { /* gone with the worker anyway */ } }
      } catch (e) {
        if (e?.cancelled != null) throw e;
        console.warn('speech detector left out:', e?.message || e);
      }
      check(m.id);
      const pieces = allPieces(r.db, r.regions, vad);
      seg = { db: r.db, pieces };
      post('pieces', { id: m.id, pieces, db: r.db, duration: a.length / 16000, vad: !!vad });
    } else if (m.type === 'lid') {
      await ensureModel(m.device, m.size);
      const t0 = performance.now();
      // pieces [from, to) of the whole list; the progress is of the whole list
      const n = seg.pieces.length, from = m.from ?? 0, to = Math.min(n, m.to ?? n);
      const probs = await lidPieces(W, audio, seg.pieces.slice(from, to), m.langs,
        f => { check(m.id); post('progress', { stage: 'lid', f: (from + f * (to - from)) / n }); });
      post('lid', { id: m.id, probs, from, seconds: (performance.now() - t0) / 1000 });
    } else if (m.type === 'voice') {
      // a small model of its own, let go of once the voices are found; the pieces become the split ones
      const t0 = performance.now();
      const VM = await loadVoice(await transformers());
      try {
        const printer = async spans => { check(m.id); return voicePrints(VM, audio, spans, () => check(m.id), PRINT_BATCH); };
        const vo = await findVoices(seg.pieces, printer, f => post('progress', { stage: 'voice', f }), { frames: m.frames });
        check(m.id);
        if (vo) seg = { ...seg, pieces: vo.pieces };
        post('voice', { id: m.id, vo, seconds: (performance.now() - t0) / 1000 });
      } finally {
        try { await VM.model.dispose(); } catch (e) { /* gone with the worker anyway */ }
      }
    } else if (m.type === 'transcribe') {
      await ensureModel(m.device, m.size);
      const wins = packWindows(audio, m.blocks.map((b, i) => ({ ...b, i })));
      const t0 = performance.now();
      // windows [k0, k1); `base` = how many words the windows before k0 had
      const k0 = m.k0 ?? 0, k1 = Math.min(wins.length, m.k1 ?? wins.length);
      let base = m.base ?? 0;
      for (let k = k0; k < k1; k++) {
        const win = wins[k];
        const from = win.map[0].s, last = win.map.at(-1), to = last.s + (last.p1 - last.p0);
        const { words, texts } = await transcribeWindow(W, win, m.lang);
        check(m.id);
        post('words', { id: m.id, k, n: wins.length, base, from, to, words: words.map(({ w, s, e, b }) => ({ w, s, e, b })) });
        // for the word review: how sure Whisper was of each word, then other spellings for the doubtful ones
        if (m.probs) {
          const ctx = await scoreWords(W, win.audio, texts, words, m.lang);
          check(m.id);
          post('probs', { id: m.id, k, base, p: words.map(w => w.p ?? 1) });
          if (m.alts) for (const g of weakGroups(words, m.thr, m.skip)) {
            const alts = await alternatives(W, ctx, g.wi, 1);
            check(m.id);
            post('alts', { id: m.id, k, from: base + g.from, wi: base + g.wi, alts });
          }
          delete ctx.hs;
        }
        base += words.length;
      }
      post('transcribed', { id: m.id, seconds: (performance.now() - t0) / 1000, next: k1 < wins.length ? k1 : null, base });
    }
  } catch (e) {
    if (e?.cancelled != null) post('cancelled', { id: e.cancelled, req: m.type });
    else post('error', { id: m.id, req: m.type, message: String(e?.message || e), stack: String(e?.stack || '') });
  } finally {
    if (m.id != null) cancelled.delete(m.id);
  }
}

// messages that arrive while the imports above are still loading are lost: say when ready
post('hello');
