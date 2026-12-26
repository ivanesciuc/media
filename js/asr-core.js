// Whisper steps used by the page: language of each speech piece, transcription of the kept
// language with word timings, a confidence per word and other spellings for the doubtful ones.
// `T` is the transformers.js module, so the same code runs in the browser worker and in Node tests.
// with the same release as this file (see worker.js)
const { SR } = await import('./segment.js' + new URL(import.meta.url).search);

// Whisper small on computers: base mislabels about twice as many pieces on interpreted sermons.
// Phones get base: a browser tab there has about 2 GB, and small needs more than that.
export const MODELS = { small: 'onnx-community/whisper-small_timestamped', base: 'onnx-community/whisper-base_timestamped' };
export const LANGS = { pt: 'portuguese', en: 'english', es: 'spanish' };

/** Loads Whisper on 'webgpu' or 'wasm'. On WebGPU the weights are half precision when the GPU
 *  supports it, else the 8-bit CPU build is used. */
export async function loadWhisper(T, device, onProgress, f16 = false, size = 'small') {
  const id = MODELS[size] || MODELS.small;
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

/** Runs fn with the decoder handing back only its logits. These calls start from no cache, so the
 *  attention cache the decoder would also return (about 110 MB a call for Whisper small) is never
 *  used; left out, it stays inside ONNX Runtime instead of piling up as garbage, which Safari is
 *  slow to collect. Same results, about a quarter less memory in Safari. */
async function logitsOnly(W, fn) {
  const sess = W.model.sessions.decoder_model_merged;
  const run = sess.run;
  sess.run = function (feeds, fetches, opts) {
    if (fetches && !Array.isArray(fetches) && typeof fetches === 'object' && !opts) { opts = fetches; fetches = undefined; }
    return run.call(this, feeds, fetches || ['logits'], opts);
  };
  try { return await fn(); } finally { sess.run = run; }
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
      const out = await logitsOnly(W, () => W.model({ encoder_outputs: new W.T.Tensor('float32', h, [1, T, D]), decoder_input_ids: sot }));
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

/** Transcribes one packed window in `lang`, with word timings mapped back to the source and the
 *  index of the block each word is in (`b`). Also returns the raw chunk texts, for `scoreWords`. */
export async function transcribeWindow(W, win, lang) {
  const opt = { language: LANGS[lang], task: 'transcribe', return_timestamps: 'word' };
  let chunks = await heard(W, win, opt);
  // Whisper can go round in a loop, saying the same few words over and over to the end of the
  // window (seen with the base model on a phone: "da diva, da diva, ..." 110 times). Once more,
  // made to repeat itself less; whatever still loops is cut where the loop starts
  let at = loopAt(chunks.map(c => c.text));
  if (at >= 0) {
    const again = await heard(W, win, { ...opt, repetition_penalty: 1.2 });
    const at2 = loopAt(again.map(c => c.text));
    if (at2 < 0 || at2 > at) { chunks = again; at = at2; }
    if (at >= 0) chunks = chunks.slice(0, at);
  }
  const words = chunks.map(c => {
    const a = toSource(win.map, c.timestamp[0]);
    const b = toSource(win.map, c.timestamp[1] ?? c.timestamp[0] + 0.2);
    return { w: c.text.trim(), s: a.t, e: Math.max(a.t + 0.05, b.block === a.block ? b.t : a.t + 0.3), b: a.block?.i };
  });
  return { words, texts: chunks.map(c => c.text) };
}
const heard = async (W, win, opt) => ((await W.asr(win.audio, opt)).chunks || []).filter(c => c.text && c.text.trim());

/** Where a transcript starts going round in a loop: the end of the first saying of a phrase of 1 to
 *  6 words that is then said again at least LOOP - 1 more times in a row; -1 if it doesn't. (People
 *  do repeat themselves, "Joel profetizou, Joel profetizou", but not five times over.) */
export const LOOP = 5;
export function loopAt(texts) {
  const t = texts.map(bare);
  for (let i = 0; i < t.length; i++) {
    for (let n = 1; n <= 6 && i + LOOP * n <= t.length; n++) {
      let r = 1;
      while (i + (r + 1) * n <= t.length && t.slice(i + r * n, i + (r + 1) * n).every((w, j) => w === t[i + j])) r++;
      if (r >= LOOP) return i + n;
    }
  }
  return -1;
}

const softmaxRow = (row) => {
  let m = -Infinity;
  for (let i = 0; i < row.length; i++) if (row[i] > m) m = row[i];
  let s = 0;
  for (let i = 0; i < row.length; i++) s += Math.exp(row[i] - m);
  return { m, s };
};

/** Teacher-forced pass: the probability Whisper gave each token of its own transcript. Sets
 *  `p` on each word (the lowest token probability inside it) and keeps the encoder states on the
 *  returned ctx for `alternatives`; drop `ctx.hs` once they are done. */
/** Whether a token holds a letter or a digit (and so is part of a word, not punctuation). */
const WORDY = new Map();
function wordy(tok, id) {
  let v = WORDY.get(id);
  if (v == null) WORDY.set(id, v = /[\p{L}\p{N}]/u.test(tok.decode([id])));
  return v;
}
/** A spelling without case or punctuation, to tell real alternatives from the same word. */
const bare = s => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();

export async function scoreWords(W, audio, texts, words, lang) {
  const { gc, tok, model, T } = W;
  const init = [gc.decoder_start_token_id, gc.lang_to_id[`<|${lang}|>`], gc.task_to_id.transcribe, gc.no_timestamps_token_id];
  const per = texts.map(t => tok.encode(t, { add_special_tokens: false }));
  const seq = init.concat(...per).slice(0, 440);
  const ctx = { audio, seq, spans: [], weak: [] };
  if (!texts.length) return ctx;
  const hs = ctx.hs = await encode(W, audio);
  const out = await logitsOnly(W, () => model({ encoder_outputs: hs, decoder_input_ids: new T.Tensor('int64', BigInt64Array.from(seq.map(BigInt)), [1, seq.length]) }));
  const V = out.logits.dims[2];
  const L = out.logits.data;
  let pos = init.length;
  per.forEach((ids, wi) => {
    let pmin = 1, kmin = 0;
    const start = pos;
    for (let k = 0; k < ids.length && pos < seq.length; k++, pos++) {
      // only the spelling counts: a full stop or a comma Whisper hesitated over is no doubt
      if (!wordy(tok, ids[k])) continue;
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
    const out = await logitsOnly(W, () => model({ encoder_outputs: hs, decoder_input_ids: new T.Tensor('int64', BigInt64Array.from(seq.map(BigInt)), [1, seq.length]) }));
    const V = out.logits.dims[2];
    return out.logits.data.subarray((seq.length - 1) * V, seq.length * V);
  };
  const prefix = ctx.seq.slice(0, sp.start + sp.kmin);
  const row = await run(prefix);
  const { m, s } = softmaxRow(row);
  const cand = [], K = n + 5;
  for (let i = 0; i < gc.eos_token_id; i++) {
    if (i === sp.ids[sp.kmin]) continue;
    const v = row[i];
    if (cand.length < K || v > cand[cand.length - 1].v) {
      cand.push({ i, v });
      cand.sort((a, b) => b.v - a.v);
      if (cand.length > K) cand.pop();
    }
  }
  const own = bare(tok.decode(sp.ids));
  const res = [];
  for (const c of cand) {
    const p = Math.exp(c.v - m) / s;
    if (p < 0.03 || res.length >= n) break;
    // a new word must not start with the alternative token when it is the word's first token
    const first = tok.decode([c.i]);
    if (sp.kmin === 0 && !/^\s/.test(first)) continue;
    if (!wordy(tok, c.i)) continue; // punctuation is not another spelling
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
    const key = bare(text);
    if (key && key !== own && /[\p{L}]/u.test(text) && !res.some(r => bare(r.text) === key)) res.push({ text, p });
  }
  return res;
}

// ---------------------------------------------------------------- voices

// Voice prints for voices.js (who speaks when): WeSpeaker's ResNet34 trained on VoxCeleb (CC BY
// 4.0), quantized to 6.7 MB; 256 numbers for a stretch of audio.
export const VOICE_MODEL = 'onnx-community/wespeaker-voxceleb-resnet34-LM';
export const VOICE_DIM = 256;

export async function loadVoice(T, device = 'wasm') {
  const [proc, model] = await Promise.all([
    T.AutoProcessor.from_pretrained(VOICE_MODEL),
    T.AutoModel.from_pretrained(VOICE_MODEL, { dtype: 'q8', device }),
  ]);
  return { proc, model, T };
}

const unitInPlace = u => {
  let q = 0;
  for (const x of u) q += x * x;
  q = Math.sqrt(q) || 1;
  for (let k = 0; k < u.length; k++) u[k] /= q;
  return u;
};

/** The voice prints of several stretches [[s, e], ...] (seconds), each scaled to length 1. Stretches
 *  of the same length go through the model together, up to `batch` at a time: about twice as fast
 *  as one by one. (The quantized model scales its numbers per call, so a print made in a batch is
 *  a little different from one made alone: under 0.03 on any of its 256 numbers.) `check()` is
 *  called between batches (to cancel). */
export async function voicePrints(V, audio, spans, check, batch = 16) {
  const feats = [];
  for (const [s, e] of spans) feats.push(await V.proc(audio.subarray(Math.floor(s * 16000), Math.floor(e * 16000))));
  const out = new Array(spans.length), byLen = new Map();
  feats.forEach((f, i) => {
    const key = Object.keys(f)[0], len = f[key].dims.join('x');
    if (!byLen.has(len)) byLen.set(len, []);
    byLen.get(len).push(i);
  });
  for (const idx of byLen.values()) {
    for (let k = 0; k < idx.length; k += batch) {
      check?.();
      const part = idx.slice(k, k + batch), key = Object.keys(feats[part[0]])[0], f0 = feats[part[0]][key];
      let input = f0;
      if (part.length > 1) {
        const sz = f0.data.length, data = new Float32Array(part.length * sz);
        part.forEach((i, j) => data.set(feats[i][key].data, j * sz));
        input = new V.T.Tensor('float32', data, [part.length, ...f0.dims.slice(1)]);
      }
      const { last_hidden_state: h } = await V.model({ [key]: input });
      part.forEach((i, j) => { out[i] = unitInPlace(Float32Array.from(h.data.subarray(j * VOICE_DIM, (j + 1) * VOICE_DIM))); });
    }
  }
  return out;
}

// ---------------------------------------------------------------- speech detection

// Silero VAD (Silero Team, MIT), the 1.2 MB model that takes the whole audio in one call (frames of
// 512 samples with 64 of context, an LSTM over them), from this site's models/ folder. It finds the
// speech the energy curve misses: quiet lines, a voice away from the mic (segment.js). Transformers.js
// keeps the file in the browser's cache under its address and never asks for it again: a new model
// goes in a folder of a new name.
export const VAD_MODEL = 'silero-vad-6.3';

// (one load at a time: each points Transformers.js at this site's folder while it loads)
let vadLoad = Promise.resolve();
export function loadVad(T, device = 'wasm', base = new URL('../models/', import.meta.url).href) {
  const run = vadLoad.then(async () => {
    const was = { local: T.env.allowLocalModels, path: T.env.localModelPath };
    T.env.allowLocalModels = true;
    T.env.localModelPath = base;
    try {
      return await T.AutoModel.from_pretrained(VAD_MODEL, { config: { model_type: 'custom' }, dtype: 'fp32', device, local_files_only: true });
    } finally {
      T.env.allowLocalModels = was.local;
      T.env.localModelPath = was.path;
    }
  });
  vadLoad = run.catch(() => {});
  return run;
}

/** Silero's speech probability for every 512 samples (32 ms) of the 16 kHz audio, 60 s per call,
 *  the model's state carried from one call to the next. */
export async function vadProbs(T, M, audio, onProgress) {
  const HOP = 512, CTX = 64, CH = 1875;
  const n = Math.floor(audio.length / HOP), out = new Float32Array(n);
  let h = new T.Tensor('float32', new Float32Array(128), [1, 1, 128]), c = new T.Tensor('float32', new Float32Array(128), [1, 1, 128]);
  for (let k0 = 0; k0 < n; k0 += CH) {
    const k1 = Math.min(n, k0 + CH), x = new Float32Array((k1 - k0) * (HOP + CTX));
    for (let k = k0; k < k1; k++) {
      const o = k * HOP - CTX, row = (k - k0) * (HOP + CTX);
      if (o >= 0) x.set(audio.subarray(o, o + HOP + CTX), row);
      else x.set(audio.subarray(0, HOP + CTX + o), row - o);
    }
    const r = await M({ input: new T.Tensor('float32', x, [k1 - k0, HOP + CTX]), h, c });
    out.set(r.speech_probs.data, k0);
    h = r.hn; c = r.cn;
    // (a moment between calls, so a cancel can come in: onProgress may throw it)
    await new Promise(res => setTimeout(res, 0));
    onProgress?.(k1 / n);
  }
  return out;
}

/** The voice print of audio[s..e] (seconds), scaled to length 1. */
export async function voicePrint(V, audio, s, e) {
  const clip = audio.subarray(Math.floor(s * 16000), Math.floor(e * 16000));
  const { last_hidden_state: h } = await V.model(await V.proc(clip));
  const u = Float32Array.from(h.data.subarray(0, VOICE_DIM));
  let q = 0;
  for (const x of u) q += x * x;
  q = Math.sqrt(q) || 1;
  for (let k = 0; k < u.length; k++) u[k] /= q;
  return u;
}
