// Whisper steps used by the page: language of each speech piece, transcription of the kept
// language with word timings, and a confidence per word. `T` is the transformers.js module, so the
// same code runs in the browser worker and in Node tests.
import { SR } from './segment.js';

export const MODELS = {
  fast: 'onnx-community/whisper-base_timestamped',
  precise: 'onnx-community/whisper-small_timestamped',
};
export const LANGS = { pt: 'portuguese', en: 'english', es: 'spanish' };

/** Loads Whisper for `quality` ('fast' | 'precise') on 'webgpu' or 'wasm'. On WebGPU the weights are
 *  half precision when the GPU supports it, else the 8-bit CPU build is used. */
export async function loadWhisper(T, quality, device, onProgress, f16 = false) {
  const id = MODELS[quality] || MODELS.precise;
  // 'webgpu32' (full precision on GPUs without f16) is only for tests: its download is twice as big
  const full = device === 'webgpu32';
  if (full) device = 'webgpu';
  else if (device === 'webgpu' && !f16) device = 'wasm';
  const dtype = device !== 'webgpu' ? { encoder_model: 'q8', decoder_model_merged: 'q8' }
    : full ? { encoder_model: 'fp32', decoder_model_merged: 'q4' }
      : { encoder_model: 'fp16', decoder_model_merged: 'q4f16' };
  const progress_callback = onProgress || undefined;
  const asr = await T.pipeline('automatic-speech-recognition', id, { dtype, device, progress_callback });
  return { asr, model: asr.model, proc: asr.processor, tok: asr.tokenizer, gc: asr.model.generation_config, T, device };
}

function softmaxPick(logits, ids) {
  const sel = ids.map(i => logits[i]);
  const m = Math.max(...sel);
  const ex = sel.map(x => Math.exp(x - m));
  const s = ex.reduce((a, b) => a + b, 0);
  return ex.map(x => x / s);
}

/** Whisper encoder states for up to 30 s of audio: a Tensor [1, 1500, d]. */
export async function encode(W, clip) {
  const { input_features } = await W.proc(clip);
  const out = await W.model.sessions.model.run({ input_features: input_features.ort_tensor });
  const hs = out.last_hidden_state;
  // WebGPU may leave the output on the GPU
  const data = hs.location && hs.location !== 'cpu' ? await hs.getData(true) : hs.data;
  return new W.T.Tensor('float32', data, hs.dims);
}

/**
 * Language of every speech piece. The encoder runs once per 30 s window (windows overlap by
 * 10 s); each piece then gets one decoder step that only sees that piece, because the encoder
 * frames outside it are replaced by the encoding of silence at the same positions. About four
 * times faster than encoding each piece alone, and as accurate once `calibrate` sets the threshold.
 * Returns, per piece, the probabilities of `langs` (e.g. {pt: .8, en: .15, es: .05}).
 */
export async function lidPieces(W, audio, pieces, langs, onProgress) {
  const WIN = 30, STEP = 20, FR = 0.02, PAD = 1;
  const total = audio.length / SR;
  const starts = [];
  for (let s = 0; ; s += STEP) {
    starts.push(Math.max(0, Math.min(s, total - WIN)));
    if (s + WIN >= total) break;
  }
  const ids = langs.map(l => W.gc.lang_to_id[`<|${l}|>`]);
  const sot = new W.T.Tensor('int64', BigInt64Array.from([BigInt(W.gc.decoder_start_token_id)]), [1, 1]);
  const sil = await encode(W, new Float32Array(SR));
  const [, T, D] = sil.dims;
  // group pieces by the window where each sits most centrally
  const byWin = new Map();
  pieces.forEach((p, i) => {
    const c = (p.s + p.e) / 2;
    let best = 0, bd = -Infinity;
    starts.forEach((s, k) => {
      const d = Math.min(c - s, s + WIN - c) - Math.max(0, s - p.s) - Math.max(0, p.e - s - WIN);
      if (d > bd) { bd = d; best = k; }
    });
    if (!byWin.has(best)) byWin.set(best, []);
    byWin.get(best).push(i);
  });
  const res = new Array(pieces.length);
  let done = 0;
  for (const [k, idx] of [...byWin.entries()].sort((a, b) => a[0] - b[0])) {
    const s0 = starts[k];
    const hs = await encode(W, audio.subarray(Math.round(s0 * SR), Math.round(Math.min(total, s0 + WIN) * SR)));
    for (const i of idx) {
      const p = pieces[i];
      const f0 = Math.max(0, Math.floor((p.s - s0) / FR) - PAD), f1 = Math.min(T, Math.ceil((p.e - s0) / FR) + PAD);
      const h = new Float32Array(sil.data);
      h.set(hs.data.subarray(f0 * D, f1 * D), f0 * D);
      const out = await W.model({ encoder_outputs: new W.T.Tensor('float32', h, [1, T, D]), decoder_input_ids: sot });
      const V = out.logits.dims.at(-1);
      const pr = softmaxPick(out.logits.data.subarray(out.logits.data.length - V), ids);
      res[i] = Object.fromEntries(langs.map((l, j) => [l, pr[j]]));
      done++;
      onProgress?.(done / pieces.length);
    }
  }
  return res;
}

/** Joins kept blocks into windows of at most `maxLen` seconds of audio (with short silences
 *  between pieces) so Whisper hears whole thoughts. Returns [{audio, map:[{p0,p1,s}]}]. */
export function packWindows(audio, blocks, maxLen = 28, gap = 0.3) {
  const wins = [];
  let cur = null;
  const g = Math.round(gap * SR);
  const flush = () => { if (cur && cur.parts.length) wins.push(cur); cur = null; };
  // split very long blocks first
  const parts = [];
  for (const b of blocks) {
    let s = b.s;
    while (b.e - s > maxLen) { parts.push({ s, e: s + maxLen, block: b }); s += maxLen; }
    parts.push({ s, e: b.e, block: b });
  }
  for (const p of parts) {
    const len = p.e - p.s;
    if (!cur) cur = { parts: [], len: 0 };
    if (cur.len + len > maxLen && cur.parts.length) { flush(); cur = { parts: [], len: 0 }; }
    cur.parts.push(p);
    cur.len += len + gap;
  }
  flush();
  return wins.map(w => {
    const n = w.parts.reduce((a, p) => a + Math.round((p.e - p.s) * SR) + g, 0);
    const buf = new Float32Array(n);
    const map = [];
    let o = 0;
    for (const p of w.parts) {
      const c = audio.subarray(Math.round(p.s * SR), Math.round(p.e * SR));
      buf.set(c, o);
      map.push({ p0: o / SR, p1: (o + c.length) / SR, s: p.s, block: p.block });
      o += c.length + g;
    }
    return { audio: buf, map };
  });
}

function toSource(map, t) {
  for (let i = 0; i < map.length; i++) {
    const m = map[i];
    const next = map[i + 1];
    if (t < m.p1 || !next || t < (m.p1 + next.p0) / 2) {
      const local = Math.min(Math.max(0, t - m.p0), m.p1 - m.p0);
      return { t: m.s + local, block: m.block };
    }
  }
  const m = map[map.length - 1];
  return { t: m.s + (m.p1 - m.p0), block: m.block };
}

/** Transcribes one packed window in `lang` with word timings mapped back to the source, and a
 *  probability per word (the lowest token probability inside the word). The returned `ctx` keeps
 *  what `alternatives` needs to suggest other spellings later. */
export async function transcribeWindow(W, win, lang) {
  const r = await W.asr(win.audio, { language: LANGS[lang], task: 'transcribe', return_timestamps: 'word' });
  const chunks = (r.chunks || []).filter(c => c.text && c.text.trim());
  const words = chunks.map(c => {
    const a = toSource(win.map, c.timestamp[0]);
    const b = toSource(win.map, c.timestamp[1] ?? c.timestamp[0] + 0.2);
    return { w: c.text.trim(), s: a.t, e: Math.max(a.t + 0.05, b.block === a.block ? b.t : a.t + 0.3) };
  });
  const ctx = await scoreWords(W, win.audio, chunks.map(c => c.text), words, lang);
  return { words, ctx };
}

const softmaxRow = (row) => {
  let m = -Infinity;
  for (let i = 0; i < row.length; i++) if (row[i] > m) m = row[i];
  let s = 0;
  for (let i = 0; i < row.length; i++) s += Math.exp(row[i] - m);
  return { m, s };
};

/** Teacher-forced pass: the probability Whisper gave each token of its own transcript. */
export async function scoreWords(W, audio, texts, words, lang) {
  const { gc, tok, model, T } = W;
  const init = [gc.decoder_start_token_id, gc.lang_to_id[`<|${lang}|>`], gc.task_to_id.transcribe, gc.no_timestamps_token_id];
  const per = texts.map(t => tok.encode(t, { add_special_tokens: false }));
  const seq = init.concat(...per).slice(0, 440);
  const ctx = { audio, seq, spans: [], weak: [] };
  if (!texts.length) return ctx;
  const hs = await encode(W, audio);
  const out = await model({ encoder_outputs: hs, decoder_input_ids: new T.Tensor('int64', BigInt64Array.from(seq.map(BigInt)), [1, seq.length]) });
  const V = out.logits.dims[2];
  const L = out.logits.data;
  let pos = init.length;
  per.forEach((ids, wi) => {
    let pmin = 1, kmin = 0;
    const start = pos;
    for (let k = 0; k < ids.length && pos < seq.length; k++, pos++) {
      const row = L.subarray((pos - 1) * V, pos * V);
      const { m, s } = softmaxRow(row);
      const p = Math.exp(row[ids[k]] - m) / s;
      if (p < pmin) { pmin = p; kmin = k; }
    }
    ctx.spans[wi] = { start, ids, kmin };
    if (words[wi]) words[wi].p = pmin;
  });
  return ctx;
}

/** Other spellings for word `wi`: the likeliest tokens at its weakest position, each completed
 *  greedily to the end of the word. */
export async function alternatives(W, ctx, wi, n = 3) {
  const { gc, tok, model, T } = W;
  const sp = ctx.spans[wi];
  if (!sp) return [];
  const hs = ctx.hs || (ctx.hs = await encode(W, ctx.audio));
  const run = async seq => {
    const out = await model({ encoder_outputs: hs, decoder_input_ids: new T.Tensor('int64', BigInt64Array.from(seq.map(BigInt)), [1, seq.length]) });
    const V = out.logits.dims[2];
    return out.logits.data.subarray((seq.length - 1) * V, seq.length * V);
  };
  const prefix = ctx.seq.slice(0, sp.start + sp.kmin);
  const row = await run(prefix);
  const { m, s } = softmaxRow(row);
  const cand = [];
  for (let i = 0; i < gc.eos_token_id; i++) {
    if (i === sp.ids[sp.kmin]) continue;
    const v = row[i];
    if (cand.length < n + 2 || v > cand[cand.length - 1].v) {
      cand.push({ i, v });
      cand.sort((a, b) => b.v - a.v);
      if (cand.length > n + 2) cand.pop();
    }
  }
  const own = tok.decode(sp.ids).trim().toLowerCase();
  const res = [];
  for (const c of cand) {
    const p = Math.exp(c.v - m) / s;
    if (p < 0.03 || res.length >= n) break;
    // a new word must not start with the alternative token when it is the word's first token
    const first = tok.decode([c.i]);
    if (sp.kmin === 0 && !/^\s/.test(first)) continue;
    const ids = sp.ids.slice(0, sp.kmin).concat(c.i);
    for (let step = 0; step < 5; step++) {
      const r = await run(prefix.concat(ids.slice(sp.kmin)));
      let best = 0, bv = -Infinity;
      for (let i = 0; i < r.length; i++) if (r[i] > bv) { bv = r[i]; best = i; }
      if (best >= gc.eos_token_id) break;
      const piece = tok.decode([best]);
      if (/^\s/.test(piece) || !/[\p{L}\p{N}]/u.test(piece)) {
        if (/^[.,!?;:]/.test(piece)) ids.push(best);
        break;
      }
      ids.push(best);
    }
    const text = tok.decode(ids).trim();
    if (text && text.toLowerCase() !== own && /[\p{L}]/u.test(text) && !res.some(r => r.text.toLowerCase() === text.toLowerCase())) res.push({ text, p });
  }
  return res;
}
