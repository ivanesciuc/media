// Speech worker: holds the 16 kHz audio and the Whisper model, and answers the page's requests:
// split the audio into pieces, the language of each piece, and the live transcript of the kept
// language. The transcript goes out window by window: first the words, then which of them Whisper
// was unsure about, then other spellings for those, so the page can show the text while the rest
// is still being heard. Nothing here waits for the user.
import * as T from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
import { speechRegions, splitPieces } from './segment.js';
import { loadWhisper, lidPieces, packWindows, transcribeWindow, scoreWords, alternatives } from './asr-core.js';
import { weakGroups } from './analyze.js';

T.env.allowLocalModels = false;
T.env.useBrowserCache = true;

let audio = null, seg = null, W = null, loading = null;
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

function ensureModel(want = 'auto') {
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
    W = await loadWhisper(T, device, onProgress, f16);
    post('model', { device: W.device, seconds: (performance.now() - t0) / 1000 });
    return W;
  })();
  return loading;
}

// one request at a time, in order (the model must not load twice)
let chain = Promise.resolve();
self.onmessage = ({ data: m }) => {
  // splitting the audio needs no model, so it doesn't wait behind the model download;
  // a cancel must reach the job that is running now
  if (m.type === 'audio') { handle(m); return; }
  if (m.type === 'cancel') { cancelled.add(m.id); return; }
  chain = chain.then(() => handle(m));
};

async function handle(m) {
  try {
    check(m.id);
    if (m.type === 'load') {
      await ensureModel(m.device);
    } else if (m.type === 'audio') {
      audio = m.audio;
      const r = speechRegions(audio);
      const pieces = splitPieces(r.db, r.regions);
      seg = { db: r.db, pieces };
      post('pieces', { pieces, db: r.db, duration: audio.length / 16000 });
    } else if (m.type === 'lid') {
      await ensureModel(m.device);
      const t0 = performance.now();
      const probs = await lidPieces(W, audio, seg.pieces, m.langs, f => { check(m.id); post('progress', { stage: 'lid', f }); });
      post('lid', { id: m.id, probs, seconds: (performance.now() - t0) / 1000 });
    } else if (m.type === 'transcribe') {
      await ensureModel(m.device);
      const wins = packWindows(audio, m.blocks.map((b, i) => ({ ...b, i })));
      const t0 = performance.now();
      let base = 0;
      for (let k = 0; k < wins.length; k++) {
        const win = wins[k];
        const from = win.map[0].s, last = win.map.at(-1), to = last.s + (last.p1 - last.p0);
        const { words, texts } = await transcribeWindow(W, win, m.lang);
        check(m.id);
        post('words', { id: m.id, k, n: wins.length, base, from, to, words: words.map(({ w, s, e, b }) => ({ w, s, e, b })) });
        // how sure Whisper was of each word, then other spellings for the doubtful ones
        const ctx = await scoreWords(W, win.audio, texts, words, m.lang);
        check(m.id);
        post('probs', { id: m.id, k, base, p: words.map(w => w.p ?? 1) });
        for (const g of weakGroups(words, m.thr, m.skip)) {
          const alts = await alternatives(W, ctx, g.wi, 1);
          check(m.id);
          post('alts', { id: m.id, k, from: base + g.from, wi: base + g.wi, alts });
        }
        delete ctx.hs;
        base += words.length;
      }
      post('transcribed', { id: m.id, seconds: (performance.now() - t0) / 1000 });
    }
  } catch (e) {
    if (e?.cancelled != null) post('cancelled', { id: e.cancelled, req: m.type });
    else post('error', { id: m.id, req: m.type, message: String(e?.message || e), stack: String(e?.stack || '') });
  } finally {
    if (m.id != null) cancelled.delete(m.id);
  }
}
