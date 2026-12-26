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
  DIP: 0.3,    // an end into the other voice in the middle of a sound moves to the quietest moment this close (s)
  DROP: 4,     // ... when that is this much quieter (dB)
  FRAG: 0.35,  // a sound this close to a stretch's edge, apart from the rest by a dip, is faded out (s)
  DEEP: 5,     // ... a dip this much under that sound (dB)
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

/** Where an end at x in the middle of a sound goes: the quietest moment within `lim` s, when that is
 *  at least `drop` dB quieter (10 ms frames, smoothed over 30 ms); else x. */
export function nextDip(db, x, lim, drop) {
  const F = 100, f0 = Math.round(x * F), f1 = Math.min(db.length - 2, Math.round((x + lim) * F));
  if (f0 < 1 || f0 >= db.length - 1) return x;
  const sm = k => (db[k - 1] + db[k] + db[k + 1]) / 3;
  let mn = sm(f0), fm = f0;
  for (let k = f0 + 1; k <= f1; k++) if (sm(k) < mn) { mn = sm(k); fm = k; }
  return sm(f0) - mn >= drop ? fm / F : x;
}

/**
 * The edges of the blocks, moved outwards (never inwards) so that the kept language's first and last
 * words stay whole, also where the other voice speaks over them:
 * - a hand-off the voices traced (voices.js, edgeReach): as far as the kept voice is heard;
 * - a hand-off with no pause and no trace (`join`): EDGE.LEAN into the other voice;
 * - an end with speech after it: past the tail of the last word, up to the next voice's start
 *   (nextOnset);
 * - an end into the other voice that is still in the middle of a sound: on to the next dip (nextDip).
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
    if (next && db?.length) {
      const on = nextOnset(db, b.e, EDGE.SNAP);
      if (on > b.e) b.e = Math.min(next.e, on);
      // no quiet before the other voice: an end into it that is still in the middle of a sound goes
      // on to the next dip, so the kept voice's last syllable under the other voice's first one
      // stays whole, and the cut falls between two sounds instead of slicing one
      else if (b.hardEnd) b.e = Math.min(next.e, nextDip(db, b.e, EDGE.DIP, EDGE.DROP));
    }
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

/** Output timeline: each block starts where the previous one ended, frame-aligned at `fps`. Keeps
 *  the blocks' `qa` and `qb` (quietEdges). */
export function timeline(blocks, fps = 30) {
  let t = 0;
  return blocks.map(b => {
    const frames = Math.max(1, Math.round((b.e - b.s) * fps));
    const seg = { s: b.s, e: b.s + frames / fps, frames, t0: t };
    if (b.qa != null) seg.qa = b.qa;
    if (b.qb != null && b.qb < seg.e) seg.qb = b.qb;
    t += frames / fps;
    return seg;
  });
}

/**
 * The sound at the two edges of each stretch: a short sound within EDGE.FRAG of an edge, apart from
 * the rest by a dip of EDGE.DEEP, is faded out, and the picture stays. Those are the other voice's
 * first syllable or breath at an end, and its last syllable at a start: most of it in a piece that
 * isn't kept, and none of it in the kept voice's own speech (its pieces, and as far as the voices
 * traced it across a hand-off, `reach`).
 * `keep` are the pieces' flags, `db` the 10 ms energy curve. Returns the stretches, those with such
 * a sound with `qa` (the sound starts there) or `qb` (it ends there).
 */
export function quietEdges(segs, pieces, keep, opt = {}) {
  const db = opt.db, reach = opt.reach || {};
  if (!db?.length || !pieces?.length) return segs;
  const own = [];
  pieces.forEach((p, i) => { if (keep[i]) own.push([Math.min(p.s, reach[i - 1]?.back ?? p.s), Math.max(p.e, reach[i]?.fwd ?? p.e)]); });
  const mine = (a, b) => own.some(([s, e]) => s < b && e > a);
  // and it is heard in a piece that isn't kept, for the most part
  const theirs = (a, b) => pieces.reduce((t, p, i) => t + (keep[i] ? 0 : Math.max(0, Math.min(b, p.e) - Math.max(a, p.s))), 0) >= 0.5 * (b - a);
  const F = 100, n = db.length, floor = floorOf(db);
  const sm = k => (db[Math.max(0, k - 1)] + db[k] + db[Math.min(n - 1, k + 1)]) / 3;
  // from the edge inwards: the frame where the sound there has fallen EDGE.DEEP under its peak
  const apart = (from, to, dir) => {
    let peak = -Infinity;
    for (let k = from; dir > 0 ? k <= to : k >= to; k += dir) {
      const v = sm(k);
      if (v > peak) peak = v;
      if (peak >= floor + EDGE.OVER && peak - v >= EDGE.DEEP) {
        // on through the dip to where it is lowest: the fade sits in the quiet
        let j = k;
        while (dir > 0 ? j < to && sm(j + dir) < sm(j) : j > to && sm(j + dir) < sm(j)) j += dir;
        return j;
      }
    }
    return null;
  };
  return segs.map(g => {
    const fs = Math.ceil(g.s * F), fe = Math.floor(g.e * F) - 1, w = Math.round(EDGE.FRAG * F);
    if (fe - fs < 3 * w) return g;
    const o = { ...g };
    const a = apart(fs, fs + w, 1), b = apart(fe, fe - w, -1);
    if (a != null && !mine(g.s, a / F) && theirs(g.s, a / F)) o.qa = a / F;
    if (b != null && !mine((b + 1) / F, g.e) && theirs((b + 1) / F, g.e)) o.qb = (b + 1) / F;
    return o;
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
