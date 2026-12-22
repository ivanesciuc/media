// Speech worker: holds the 16 kHz audio and the Whisper model, and answers the page's requests
// (find pieces + their language, transcribe the kept language, suggest spellings).
import * as T from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
import { speechRegions, splitPieces } from './segment.js';
import { loadWhisper, lidPieces, packWindows, transcribeWindow, alternatives } from './asr-core.js';

T.env.allowLocalModels = false;
T.env.useBrowserCache = true;

let audio = null, seg = null, W = null, ctxs = [];
const post = (type, data = {}) => self.postMessage({ type, ...data });

async function pickDevice(want) {
  if (want === 'wasm' || want === 'webgpu32') return { device: want, f16: false };
  // 'auto' and 'webgpu': the GPU when it has half precision, else the CPU
  try {
    const ad = await navigator.gpu?.requestAdapter();
    if (ad) return { device: 'webgpu', f16: ad.features.has('shader-f16') };
  } catch (e) { /* no WebGPU */ }
  return { device: 'wasm', f16: false };
}

async function ensureModel(quality, want) {
  if (W && W.quality === quality) return W;
  if (W) { try { await W.asr.dispose(); } catch (e) { /* ignore */ } W = null; }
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
  W = await loadWhisper(T, quality, device, onProgress, f16);
  W.quality = quality;
  post('model', { device: W.device, quality, seconds: (performance.now() - t0) / 1000 });
  return W;
}

// one request at a time, in order (the model must not load twice)
let chain = Promise.resolve();
self.onmessage = ({ data: m }) => {
  // splitting the audio into pieces needs no model, so it doesn't wait behind the model download
  if (m.type === 'audio') { handle(m); return; }
  chain = chain.then(() => handle(m));
};

async function handle(m) {
  try {
    if (m.type === 'load') {
      await ensureModel(m.quality, m.device);
    } else if (m.type === 'audio') {
      audio = m.audio;
      const r = speechRegions(audio);
      const pieces = splitPieces(r.db, r.regions);
      seg = { db: r.db, pieces };
      post('pieces', { pieces, db: r.db, duration: audio.length / 16000 });
    } else if (m.type === 'lid') {
      await ensureModel(m.quality, m.device);
      const t0 = performance.now();
      const probs = await lidPieces(W, audio, seg.pieces, m.langs, f => post('progress', { stage: 'lid', f }));
      post('lid', { probs, seconds: (performance.now() - t0) / 1000 });
    } else if (m.type === 'transcribe') {
      await ensureModel(m.quality, m.device);
      ctxs = [];
      const wins = packWindows(audio, m.blocks);
      const t0 = performance.now();
      for (let k = 0; k < wins.length; k++) {
        const { words, ctx } = await transcribeWindow(W, wins[k], m.lang);
        words.forEach((w, i) => { w.win = k; w.wi = i; });
        ctxs.push(ctx);
        post('words', { id: m.id, k, n: wins.length, words, seconds: (performance.now() - t0) / 1000 });
      }
      post('transcribed', { id: m.id, seconds: (performance.now() - t0) / 1000 });
    } else if (m.type === 'alts') {
      const out = [];
      for (const { win, wi } of m.words) {
        out.push({ win, wi, alts: ctxs[win] ? await alternatives(W, ctxs[win], wi) : [] });
      }
      // encoder states are only needed while suggestions are made
      ctxs.forEach(c => { delete c.hs; });
      post('alts', { id: m.id, out });
    }
  } catch (e) {
    post('error', { req: m.type, message: String(e?.message || e), stack: String(e?.stack || '') });
  }
}
