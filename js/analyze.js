// Turns per-piece language probabilities into a cut: which languages the video has, which pieces
// to keep, and the blocks of source time that make the output, with their edges placed so that no
// word of the kept language is cut short.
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
 * Where the voice changes twice with no pause (A, then B over or instead of it, then A again: the
 * parts of one piece split by voices.js), a short middle part that isn't kept but sits between two
 * kept ones is kept too: the kept voice most likely went on under the other one (someone saying a
 * word over the interpreter). `keep` are the flags of `pieces`; returns new flags.
 */
export function bridge(pieces, keep, maxLen = 1.5) {
  return keep.map((k, i) => k || (!!pieces[i].join && !!pieces[i + 1]?.join && !!keep[i - 1] && !!keep[i + 1]
    && pieces[i].e - pieces[i].s <= maxLen));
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
  // edges that touch a removed piece are hard edges (placeEdges moves them). Soft edges (silence on
  // the other side) get a little air, as the energy gate starts late on soft onsets.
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

/** The noise floor of a 10 ms energy curve (dB): its 10th percentile, kept per curve. */
const floors = new WeakMap();
function floorOf(db) {
  if (!floors.has(db)) {
    const v = Float32Array.from(db).sort();
    floors.set(db, v.length ? v[Math.floor(v.length * 0.1)] : -90);
  }
  return floors.get(db);
}

export const EDGE = {
  LEAN: 0.2,   // a hand-off with no pause and no voice trace: the cut leans this far into the other voice (s)
  HEAD: 0.05,  // a hand-off into the kept language starts this much earlier still (a soft first consonant)
  SNAP: 0.4,   // an end moves past its last word's tail to the next voice's start, when that is this close (s)
  RISE: 6,     // ... a start: the sound rising this many dB out of the quiet after the tail
  OVER: 4,     // ... to a level at least this far over the noise floor (dB)
};

/** After an end at x: the moment just before the next voice starts, when the sound first falls into
 *  a quiet stretch (the tail of the last word) and then rises out of it within `lim` seconds. */
export function nextOnset(db, x, lim, floor = floorOf(db)) {
  const F = 100, f0 = Math.round(x * F), f1 = Math.min(db.length - 2, Math.round((x + lim) * F));
  if (f0 < 0 || f0 >= db.length) return x;
  let mn = db[f0], fm = f0;
  for (let k = f0 + 1; k <= f1; k++) {
    if (db[k] < mn) { mn = db[k]; fm = k; }
    if (db[k] - mn >= EDGE.RISE && db[k + 1] - mn >= EDGE.RISE && db[k] >= floor + EDGE.OVER) {
      // back down the rise to where it leaves the quiet
      let j = k;
      while (j > fm && db[j - 1] > mn + 1.5) j--;
      return Math.max(x, (j - 1) / F);
    }
  }
  return x;
}

/**
 * The edges of the blocks, moved outwards (never inwards) so that the kept language's first and last
 * words stay whole, also where the other voice speaks over them:
 * - a hand-off the voices traced (voices.js, edgeReach): as far as the kept voice is heard;
 * - a hand-off with no pause and no trace (`join`): EDGE.LEAN into the other voice;
 * - an end with speech after it: past the tail of the last word, up to the next voice's start
 *   (nextOnset).
 * Never past the far edge of the piece next to it. Blocks that come to touch are joined.
 * `opt`: `reach` (findVoices' `reach`, for these pieces), `db` (the 10 ms energy curve, segment.js).
 */
export function placeEdges(blocks, pieces, opt = {}) {
  const reach = opt.reach || {}, db = opt.db;
  for (const b of blocks) {
    const first = b.pieces[0], last = b.pieces.at(-1), prev = pieces[first - 1], next = pieces[last + 1];
    if (b.hardStart) {
      const r = reach[first - 1]?.back;
      if (r != null) b.s = Math.min(b.s, r);
      else if (pieces[first].join) b.s -= EDGE.LEAN;
      b.s = Math.max(prev.s, b.s - EDGE.HEAD);
    }
    if (b.hardEnd) {
      const r = reach[last]?.fwd;
      if (r != null) b.e = Math.max(b.e, Math.min(next.e, r));
      else if (next.join) b.e = Math.min(next.e, b.e + EDGE.LEAN);
    }
    // also after the voices' reach: the kept voice's last word can fade on past where its print
    // stops winning (on the test sermon this kept the end of three phrases whole)
    if (next && db?.length) b.e = Math.min(next.e, Math.max(b.e, nextOnset(db, b.e, EDGE.SNAP)));
  }
  // blocks that touch, or have nothing left out between them (no piece that isn't kept), are joined
  const kept = new Set(blocks.flatMap(b => b.pieces));
  const left = (a, z) => pieces.some((p, i) => !kept.has(i) && Math.min(p.e, z) - Math.max(p.s, a) > 0.05);
  const out = [];
  for (const b of [...blocks].sort((x, y) => x.s - y.s)) {
    const l = out.at(-1);
    if (l && (b.s <= l.e + 0.02 || (b.s - l.e < 0.3 && !left(l.e, b.s)))) { l.e = Math.max(l.e, b.e); l.pieces = [...l.pieces, ...b.pieces]; l.hardEnd = b.hardEnd; }
    else out.push({ ...b });
  }
  return out;
}

/**
 * The user's own edits on top of the automatic cut. Each edit {keep, s, e} puts that stretch of
 * source time in the video (keep) or takes it out, in the order they were made; stretches that end
 * up touching are joined. Returns sorted {s, e}, none shorter than `minLen`.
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
