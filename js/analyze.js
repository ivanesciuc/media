// Turns per-piece language probabilities into a cut: which languages the video has, which pieces
// to keep, which ones to ask the user about, and the blocks of source time that make the output.
// Pure functions (no DOM), shared by the page and the Node tests.

const logit = (a, b) => Math.log(Math.max(a, 1e-4) / Math.max(b, 1e-4));

/**
 * Decides the language of each piece. Whisper scores are biased (with the masked encoder it leans
 * towards English), so with two languages the threshold between them is learned from the video
 * itself: a 2-means split of log(pA / pB). Pieces close to that threshold are marked `unsure`.
 * Returns {langs: [present languages, most spoken first], share (raw scores), time (share of the
 * speech time by label), items: [{lang, margin, unsure}]}.
 */
export function calibrate(pieces, probs, langs = ['pt', 'en', 'es']) {
  const dur = pieces.map(p => Math.max(0.05, p.e - p.s));
  const tot = dur.reduce((a, b) => a + b, 0);
  const share = Object.fromEntries(langs.map(l => [l, probs.reduce((s, p, i) => s + p[l] * dur[i], 0) / tot]));
  // a language is present when it wins a fair share of the time, or wins outright somewhere
  const wins = Object.fromEntries(langs.map(l => [l, 0]));
  probs.forEach((p, i) => { const top = langs.reduce((a, b) => (p[b] > p[a] ? b : a)); wins[top] += dur[i]; });
  let present = langs.filter(l => share[l] >= 0.12 || wins[l] / tot >= 0.12)
    .sort((a, b) => share[b] - share[a]);
  if (!present.length) present = [langs.reduce((a, b) => (share[b] > share[a] ? b : a))];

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

/** Source time -> output time (null when that moment was cut). */
export function toOutput(segs, t) {
  for (const g of segs) if (t >= g.s - 1e-6 && t <= g.e + 1e-6) return g.t0 + (t - g.s);
  return null;
}

/** Words of the kept language placed on the output timeline. */
export function placeWords(segs, words) {
  const out = [];
  for (const w of words) {
    const g = segs.find(g => w.s < g.e && w.e > g.s);
    if (!g) continue;
    const s = Math.max(w.s, g.s), e = Math.min(w.e, g.e);
    out.push({ ...w, src: w.s, s: g.t0 + (s - g.s), e: g.t0 + (e - g.s) });
  }
  return out;
}

/**
 * Things to ask the user: pieces whose language is unsure, then words Whisper was unsure about
 * (grouped when they are next to each other). At most `max` of each, the least certain first.
 */
export function reviewItems(pieces, calib, words, opt = {}) {
  const max = opt.max ?? 12, pMin = opt.pMin ?? 0.45;
  const lang = calib.items.map((it, i) => ({ kind: 'lang', i, s: pieces[i].s, e: pieces[i].e, lang: it.lang, margin: it.margin }))
    .filter((x, i) => calib.items[i].unsure)
    .sort((a, b) => a.margin - b.margin).slice(0, max).sort((a, b) => a.s - b.s);
  const groups = [];
  words.forEach((w, i) => {
    if ((w.p ?? 1) >= pMin) return;
    const g = groups.at(-1);
    if (g && g.to === i - 1) { g.to = i; g.p = Math.min(g.p, w.p); } else groups.push({ from: i, to: i, p: w.p });
  });
  const word = groups.sort((a, b) => a.p - b.p).slice(0, max).sort((a, b) => a.from - b.from)
    .map(g => ({ kind: 'word', from: g.from, to: g.to, p: g.p, s: words[g.from].s, e: words[g.to].e }));
  return { lang, word };
}
