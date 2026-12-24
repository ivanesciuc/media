// Turns per-piece language probabilities into a cut: which languages the video has, which pieces
// to keep, which ones to ask the user about, and the blocks of source time that make the output.
// Pure functions (no DOM), shared by the page and the Node tests.

const logit = (a, b) => Math.log(Math.max(a, 1e-4) / Math.max(b, 1e-4));

/**
 * Decides the language of each piece. With `opt.given`, `langs` are the languages the user said the
 * video has; otherwise the ones that score enough are taken as present. Whisper scores are biased (with the masked encoder it leans
 * towards English), so with two languages the threshold between them is learned from the video
 * itself: a 2-means split of log(pA / pB). Pieces close to that threshold are marked `unsure`.
 * Returns {langs: [present languages, most spoken first], share (raw scores), time (share of the
 * speech time by label), items: [{lang, margin, unsure}]}.
 */
export function calibrate(pieces, probs, langs = ['pt', 'en', 'es'], opt = {}) {
  const dur = pieces.map(p => Math.max(0.05, p.e - p.s));
  const tot = dur.reduce((a, b) => a + b, 0);
  const share = Object.fromEntries(langs.map(l => [l, probs.reduce((s, p, i) => s + (p[l] ?? 0) * dur[i], 0) / tot]));
  let present;
  if (opt.given) {
    // the user said which languages the video has: all of them are in it
    present = [...langs].sort((a, b) => share[b] - share[a]);
  } else {
    // a language is present when it wins a fair share of the time, or wins outright somewhere
    const wins = Object.fromEntries(langs.map(l => [l, 0]));
    probs.forEach((p, i) => { const top = langs.reduce((a, b) => (p[b] > p[a] ? b : a)); wins[top] += dur[i]; });
    present = langs.filter(l => share[l] >= 0.12 || wins[l] / tot >= 0.12)
      .sort((a, b) => share[b] - share[a]);
    if (!present.length) present = [langs.reduce((a, b) => (share[b] > share[a] ? b : a))];
  }

  if (present.length === 1) {
    const time = Object.fromEntries(langs.map(l => [l, l === present[0] ? 1 : 0]));
    return { langs: present, share, time, items: probs.map(() => ({ lang: present[0], margin: 9, unsure: false })) };
  }
  const [A, B] = present;
  const L = probs.map(p => logit(p[A], p[B]));
  const { thr, hi, lo } = twoMeans(L);
  const sep = hi - lo;
  // weak separation means the scores do not split into two groups: trust the plain argmax
  const t = sep >= 1.5 ? thr : 0;
  const half = Math.max(1, sep / 2);
  const items = probs.map((p, i) => {
    let lang = L[i] > t ? A : B;
    let margin = Math.abs(L[i] - t) / half;
    const C = present[2];
    if (C && p[C] > Math.max(p[A], p[B])) { lang = C; margin = logit(p[C], Math.max(p[A], p[B])); }
    // very short pieces carry little evidence
    if (dur[i] < 0.5) margin *= dur[i] / 0.5;
    return { lang, margin, unsure: margin < 0.35 };
  });
  // share of the speech time each language gets once every piece has its label (what the page shows)
  const time = Object.fromEntries(langs.map(l => [l, 0]));
  items.forEach((it, i) => { time[it.lang] += dur[i] / tot; });
  return { langs: present.slice(0, 3), share, time, thr: t, items };
}

/**
 * The voices, as a second opinion on the languages. In a sermon with an interpreter each language
 * has its own voice, and the voice tells the language where the language detector can't (a short
 * piece, a name, a shout, a word that is the same in both). Each language's voice is the mean voice
 * print of the pieces whose language the detector is sure of; every piece is then compared with
 * each voice. The voices are used only if they agree with those sure pieces (each one left out in
 * turn: 80% or more) and are well apart; a video in which one person speaks both languages fails
 * that, and keeps the detector's answer. When they are used, a clear voice decides the piece's
 * language (and settles a doubt), and a weak voice that disagrees with the detector makes the
 * piece a doubt, to be asked.
 * `prints`: VOICE_DIM numbers per piece (asr-core.js), NaN where there are none.
 * Returns {on, agree, sep} and, when on, the new `items` and the pieces that `changed`.
 */
export function voiceCheck(pieces, cal, prints, D = 256) {
  const MIN = 0.5, AGREE = 0.8, SEP = 1.5, CLEAR = 0.08;
  const langs = cal.langs;
  if (langs.length < 2 || !prints) return null;
  const n = pieces.length, dur = pieces.map(p => p.e - p.s);
  const unit = v => { let q = 0; for (const x of v) q += x * x; q = Math.sqrt(q) || 1; return v.map(x => x / q); };
  const dot = (a, b) => { let q = 0; for (let k = 0; k < D; k++) q += a[k] * b[k]; return q; };
  const X = pieces.map((p, i) => {
    const v = prints.subarray(i * D, i * D + D);
    return dur[i] >= MIN && v.length === D && Number.isFinite(v[0]) ? unit(Float32Array.from(v)) : null;
  });
  const sure = Object.fromEntries(langs.map(L => [L, []]));
  cal.items.forEach((it, i) => { if (X[i] && !it.unsure && sure[it.lang]) sure[it.lang].push(i); });
  if (langs.some(L => sure[L].length < 3)) return { on: false, agree: 0, sep: 0, why: 'few' };
  const sum = {};
  for (const L of langs) {
    sum[L] = new Float32Array(D);
    for (const i of sure[L]) for (let k = 0; k < D; k++) sum[L][k] += X[i][k] * dur[i];
  }
  const C = Object.fromEntries(langs.map(L => [L, unit(sum[L])]));
  // each sure piece against its language's voice made without it, and the other voices
  const q = [];
  for (const L of langs) for (const i of sure[L]) {
    const own = unit(sum[L].map((x, k) => x - X[i][k] * dur[i]));
    q.push(dot(X[i], own) - Math.max(...langs.filter(M => M !== L).map(M => dot(X[i], C[M]))));
  }
  const agree = q.filter(x => x > 0).length / q.length;
  const ord = [...q].sort((a, b) => a - b), med = ord[ord.length >> 1];
  const mean = q.reduce((a, b) => a + b, 0) / q.length;
  const sd = Math.sqrt(q.reduce((a, b) => a + (b - mean) ** 2, 0) / q.length) || 1e-6;
  const sep = (2 * med) / sd;
  if (agree < AGREE || sep < SEP) return { on: false, agree, sep };
  const items = cal.items.map(it => ({ ...it })), changed = [];
  for (let i = 0; i < n; i++) {
    if (!X[i]) continue;
    const sc = langs.map(L => [L, dot(X[i], C[L])]).sort((a, b) => b[1] - a[1]);
    const lang = sc[0][0], margin = sc[0][1] - sc[1][1], it = items[i];
    if (margin >= CLEAR) {
      if (it.lang !== lang || it.unsure) changed.push(i);
      it.lang = lang; it.unsure = false; it.voice = true;
    } else if (lang !== it.lang && !it.unsure) { it.unsure = true; changed.push(i); }
  }
  // the share of each language, with the new labels
  const tot = dur.reduce((a, b) => a + Math.max(0.05, b), 0), time = Object.fromEntries(Object.keys(cal.time).map(l => [l, 0]));
  items.forEach((it, i) => { time[it.lang] = (time[it.lang] ?? 0) + Math.max(0.05, dur[i]) / tot; });
  return { on: true, agree, sep, items, changed, time };
}

function twoMeans(v) {
  const s = [...v].sort((a, b) => a - b);
  if (s.length < 2) return { thr: 0, hi: s[0] ?? 0, lo: s[0] ?? 0 };
  let best = null;
  for (let i = 1; i < s.length; i++) {
    const a = s.slice(0, i), b = s.slice(i);
    const ma = a.reduce((x, y) => x + y, 0) / a.length, mb = b.reduce((x, y) => x + y, 0) / b.length;
    const cost = a.reduce((x, y) => x + (y - ma) ** 2, 0) + b.reduce((x, y) => x + (y - mb) ** 2, 0);
    if (!best || cost < best.cost) best = { cost, thr: (s[i - 1] + s[i]) / 2, lo: ma, hi: mb };
  }
  return best;
}

/**
 * Source-time blocks to keep: runs of pieces whose `keep` flag is true. Kept pieces that touch (split
 * at a breath) are joined; a silence longer than `maxPause` inside a run is shortened.
 */
export function buildBlocks(pieces, keep, opt = {}) {
  const maxPause = opt.maxPause ?? 0.7;
  const blocks = [];
  let cur = null;
  pieces.forEach((p, i) => {
    if (!keep[i]) { if (cur) { blocks.push(cur); cur = null; } return; }
    if (cur && p.s - cur.e <= maxPause) { cur.e = Math.max(cur.e, p.e); cur.pieces.push(i); return; }
    if (cur) blocks.push(cur);
    cur = { s: p.s, e: p.e, pieces: [i] };
  });
  if (cur) blocks.push(cur);
  // edges that touch a removed piece are hard edges: don't pad into the other language. Soft
  // edges (silence on the other side) get a little air, as the energy gate starts late on soft onsets.
  blocks.forEach(b => {
    const first = b.pieces[0], last = b.pieces.at(-1);
    const prev = pieces[first - 1], next = pieces[last + 1];
    b.hardStart = !!prev && !keep[first - 1] && b.s - prev.e < 0.35;
    b.hardEnd = !!next && !keep[last + 1] && next.s - b.e < 0.35;
    if (!b.hardStart) b.s = Math.max(prev ? prev.e + 0.1 : 0, b.s - 0.15);
    if (!b.hardEnd) b.e = Math.min(next ? next.s - 0.1 : (opt.duration ?? Infinity), b.e + 0.2);
  });
  return blocks;
}

/**
 * Tightens block edges with the word timings of the kept language. At a hard edge (a hand-off to
 * the other language) the cut moves to the quietest 10 ms frame between the last word and the
 * block end (or the block start and the first word), when that frame is a real dip.
 * `db` is the 10 ms energy curve from segment.js.
 */
export function refineBlocks(blocks, words, db) {
  const F = 100;
  const level = (a, b) => {
    const v = Array.from(db.subarray(Math.floor(a * F), Math.ceil(b * F))).sort((x, y) => x - y);
    return v[Math.floor(v.length * 0.75)] ?? 0;
  };
  // scanning in `dir` from t0 towards t1: the first frame at least 6 dB under the block level, then
  // along that valley to its lowest point (a rise of 3 dB ends the valley)
  const valley = (t0, t1, lv, dir) => {
    let f = Math.round(t0 * F);
    const end = Math.round(t1 * F);
    const inside = g => g >= 0 && g < db.length && (dir > 0 ? g < end : g > end);
    while (inside(f) && db[f] > lv - 6) f += dir;
    if (!inside(f)) return null;
    let best = f;
    for (let g = f; inside(g) && db[g] - db[best] < 3; g += dir) if (db[g] < db[best]) best = g;
    return best / F;
  };
  for (const b of blocks) {
    const ws = words.filter(w => w.s < b.e && w.e > b.s);
    if (!ws.length || !db) continue;
    const lv = level(b.s, b.e);
    if (b.hardEnd) {
      const t = valley(ws.at(-1).e - 0.12, b.e, lv, 1);
      if (t != null && b.e - t > 0.06) b.e = t + 0.04;
    }
    if (b.hardStart) {
      const t = valley(ws[0].s, b.s, lv, -1);
      if (t != null && t - b.s > 0.06) b.s = t - 0.02;
    }
  }
  return blocks.filter(b => b.e - b.s > 0.25);
}

/**
 * Cuts time ranges out of the blocks (words the user said are in the other language). A block that
 * loses its middle is split in two; the new edges are hand-offs, so `refineBlocks` treats them as
 * hard edges.
 */
export function dropRanges(blocks, ranges) {
  let out = blocks;
  for (const [s, e] of ranges) {
    out = out.flatMap(b => {
      if (e <= b.s || s >= b.e) return [b];
      const parts = [];
      if (s > b.s) parts.push({ ...b, e: s, hardEnd: true });
      if (e < b.e) parts.push({ ...b, s: e, hardStart: true });
      return parts;
    });
  }
  return out;
}

/**
 * The stretch of source time to drop when the user says words i0..i1 (at a hand-off) are not in the
 * kept language. Whisper squeezes the timing of the words next to a cut, so each side moves to the
 * quietest 10 ms frame within 0.3 s outwards of the word (never past the middle of the kept word
 * next to it); a side with no kept word after it in the block runs to the block's edge.
 * `blocks` are the transcription blocks the words' `b` points into.
 */
export function dropSpan(words, i0, i1, blocks, db) {
  const F = 100;
  const quietest = (a, b) => {
    let best = Math.max(0, Math.round(a * F));
    for (let f = best; f <= Math.round(b * F) && f < db.length; f++) if (db[f] < db[best]) best = f;
    return best / F;
  };
  const w0 = words[i0], w1 = words[i1], prev = words[i0 - 1], next = words[i1 + 1], blk = blocks[w0.b];
  const s = prev && prev.b === w0.b ? quietest(Math.max(w0.s - 0.3, (prev.s + prev.e) / 2), w0.s + 0.05) : blk.s;
  const e = next && next.b === w1.b ? quietest(w1.e - 0.05, Math.min(w1.e + 0.3, (next.s + next.e) / 2)) : blocks[w1.b].e;
  return [s, e];
}

/**
 * The user's own edits on top of the automatic cut. Each edit {keep, s, e} puts that stretch of
 * source time in the video (keep) or takes it out, in the order they were made; stretches that end
 * up touching are joined. The automatic cut can keep improving underneath (Whisper refines it
 * window by window) and the edits still apply. Returns sorted {s, e}, none shorter than `minLen`.
 */
export function applyEdits(blocks, edits, minLen = 0.12) {
  let segs = blocks.map(b => ({ s: b.s, e: b.e })).sort((a, b) => a.s - b.s);
  for (const op of edits) {
    if (!(op.e > op.s)) continue;
    if (op.keep) {
      const out = [];
      for (const g of [...segs, { s: op.s, e: op.e }].sort((a, b) => a.s - b.s)) {
        const last = out.at(-1);
        if (last && g.s <= last.e + 0.02) last.e = Math.max(last.e, g.e);
        else out.push({ ...g });
      }
      segs = out;
    } else {
      segs = segs.flatMap(g => {
        if (op.e <= g.s || op.s >= g.e) return [g];
        const parts = [];
        if (op.s > g.s) parts.push({ s: g.s, e: op.s });
        if (op.e < g.e) parts.push({ s: op.e, e: g.e });
        return parts;
      });
    }
  }
  return segs.filter(g => g.e - g.s >= minLen);
}

/** Output timeline: each block starts where the previous one ended, frame-aligned at `fps`. */
export function timeline(blocks, fps = 30) {
  let t = 0;
  return blocks.map(b => {
    const frames = Math.max(1, Math.round((b.e - b.s) * fps));
    const seg = { s: b.s, e: b.s + frames / fps, frames, t0: t };
    t += frames / fps;
    return seg;
  });
}

/**
 * Whether the run of words `g` ({from, to}, indices into `words`) sits where one language hands off
 * to another: the speech just before it and the speech just after it are in different languages.
 * Only there can a word Whisper was unsure of move the cut; inside a stretch of one language it
 * does not matter. The neighbour on each side is the next word of the same block, or else the
 * next piece; `kept(i)` says whether piece i is in the kept language. At the very start or end
 * of the video there is no hand-off.
 */
export function atHandoff(g, words, nPieces, kept) {
  const side = (w, edge, dir) => {
    if (w && w.b === edge.b) return kept(w.piece);
    const p = edge.piece + dir;
    return p >= 0 && p < nPieces ? kept(p) : null;
  };
  const before = side(words[g.from - 1], words[g.from], -1);
  const after = side(words[g.to + 1], words[g.to], 1);
  return before != null && after != null && before !== after;
}

/**
 * Words to show as doubts: runs of next-to-each-other words Whisper gave less than `thr`
 * probability, in the same block, outside the `skip` ranges (pieces whose language is itself in
 * doubt) and with at least one letter. `wi` is the least sure word of the run. Shared by the
 * worker (which finds other spellings for them) and the page (which marks them).
 */
export function weakGroups(words, thr = 0.4, skip = []) {
  const out = [];
  const skipped = w => skip.some(([s, e]) => w.s < e && w.e > s);
  words.forEach((w, i) => {
    const weak = (w.p ?? 1) < thr && /\p{L}/u.test(w.w) && !skipped(w);
    if (!weak) return;
    const g = out.at(-1);
    if (g && g.to === i - 1 && words[g.to].b === w.b) {
      g.to = i;
      if (w.p < g.p) { g.p = w.p; g.wi = i; }
    } else out.push({ from: i, to: i, wi: i, p: w.p });
  });
  return out;
}
