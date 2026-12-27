// Voices first: who speaks when, from voice prints alone, before (and apart from) the languages.
// The speech pieces are cut into segments of about 0.8 s; each gets a WeSpeaker voice print
// (asr-core.js), and the segments are grouped into voices with no help from Whisper. A piece in
// which the voice changes without a pause is split where it changes. At every hand-off between two
// voices (a split, or two pieces with hardly a pause between them) each voice's reach across it is
// traced (edgeReach): where one speaks over the other, or the change was placed a little late, the
// kept voice's last or first words still stay whole (placeEdges, analyze.js). Before that, every
// stretch of speech where the voices mix is heard again frame by frame (relabel): prints of 0.8 s
// every 0.2 s, and the voice of each frame chosen to fit them best with a small cost for every change
// of voice, so a change inside a short piece, or a piece no voice was clear for, is split where the
// voice really changes. Who is the main speaker and who interprets comes from the rhythm of the turns
// (findRoles). In the language fallback (when the voices can't be told apart well enough to cut by
// person), once Whisper
// has the language of each piece, each voice is named by the
// pieces of it Whisper is sure of (voiceLangs), and a voice's language decides its pieces. A voice
// whose sure pieces are in more than one language (a person who speaks both, or two people the
// prints can't tell apart) is not used: its pieces keep Whisper's answer. Two voices at once can't
// be told apart this way: the print of a mix takes after the louder one.
// Shared by the speech worker (findVoices) and the page (voiceLangs).

export const V = {
  DIM: 256,
  MIN: 0.5,      // shortest stretch that gets a voice print (s)
  SEG: 0.8,      // segment length to aim for (s)
  SEGMIN: 0.6,   // shortest segment when a piece is cut in several
  STOP: 0.10,    // two groups of segments are one voice while their mean similarity is at least this
  MAXC: 400,     // segments grouped one by one; the others join the nearest voice
  CLEAR: 0.08,   // a voice is clear when its similarity beats the next voice's by this much
  THIRD: 0.1,    // a third group is a voice of its own only with this share of the speech; a smaller
                 // one is both voices at once, or one of them in another register (on the test
                 // sermons, never a third person): its segments go to the nearest voice
  ODD: 0.16,     // a segment nearer such a small group than to either voice is clear only by this much
                 // (else unclear, heard again): a word over the interpreter's mic stays rather than goes
  WIN: 0.8,      // each side's window when a change is placed
  CONTRAST: 0.7, // a change is kept when its two windows differ by this much (both margins together)
  PARTM: 0.15,   // ... and each part it makes, heard whole, is its voice by this much
  PART: 0.6,     // shortest part a piece is split into (s): a shorter print is not reliable
  SEP: 1.5,      // the voices are used only when they are this far apart (see check), and
  AGREE: 0.8,    // ... this share of the segments is nearer its own voice than any other,
  SHARE: 0.7,    // ... and this share of the speech has a clear voice (in a real video nearly all)
  NAME: 0.8,     // a voice is named a language when that much of its sure speech is in it
  NAMEN: 3,      // ... from at least this many sure pieces
  RNAME: 0.6,    // or, when that names fewer than two languages: the voice that leans the most to one
                 // language and the voice that leans the most to the other are named so, when this
                 // much of each one's sure speech is in its language
  RGAP: 1,       // ... and their leanings (mean signed margin, calibrate's scale) are this far apart
  BOTH: 0.25,    // a piece about this close to two voices of different languages, and to neither
                 // clearly more, has both at once (one over the other): it is kept, whichever is
  HAND: 0.1,     // a hand-off: two pieces of different voices with less than this between them (s),
                 // where one can start before the other ends
  RWIN: 0.4,     // ... where each voice's reach across it is traced with prints this long (s)
  RSTEP: 0.1,    // ... every this many seconds
  REACH: 1.0,    // ... at most this far past the hand-off (s)
  RTOL: 0,       // ... while that side's voice is heard: its margin over the other at least -RTOL
  // relabel: each stretch of speech where the voices mix, heard again frame by frame
  LGAP: 0.25,    // pieces with less than this between them are one stretch (s)
  LNEAR: 0.16,   // a stretch mixes also when a piece in it is its voice by less than this: a piece that
                 // holds both voices with no pause between them prints as the louder one, by a little
  LHOP: 0.2,     // a frame every this many seconds ...
  LWIN: 0.8,     // ... each a print this long, centred on it (s; shorter at a stretch's edges ...
  LMIN: 0.4,     // ... but never shorter than this; a stretch shorter than this is left as it is)
  LMAXF: 1500,   // at most this many frames in all: on a long sermon they go to the stretches that
                 // need them most, each heard at full detail (on a 15-minute test sermon this did
                 // better than hearing every stretch again, with 40% fewer prints; a short one
                 // never reaches it: every unclear stretch is heard again)
  LTAU: 0.1,     // the cost of a change of voice from one frame to the next (in similarity)
  LPART: 0.4,    // a piece is split where the frames' voice changes, into parts of at least this (s)
  QUIET: 0.16,   // a quiet piece (heard by Silero only) is cut only when its print is nearer the
                 // interpreter than the main speaker by this much (its print is less sure); but one
                 // that only the interpreter's speech runs into, with no pause (the soft end or start
                 // of it), by CLEAR, as any other piece
};

const dot = (a, b) => { let q = 0; for (let k = 0; k < a.length; k++) q += a[k] * b[k]; return q; };
const unit = v => { let q = 0; for (const x of v) q += x * x; q = Math.sqrt(q) || 1; return Float32Array.from(v, x => x / q); };
function mean(prints, w) {
  const s = new Float32Array(V.DIM);
  prints.forEach((p, i) => { for (let k = 0; k < V.DIM; k++) s[k] += p[k] * (w ? w[i] : 1); });
  return unit(s);
}

/** Segments of about SEG seconds that cover each piece of MIN seconds or more. */
export function voiceSegments(pieces) {
  const out = [];
  pieces.forEach((p, i) => {
    const d = p.e - p.s;
    if (d < V.MIN) return;
    let n = Math.max(1, Math.round(d / V.SEG));
    while (n > 1 && d / n < V.SEGMIN) n--;
    for (let k = 0; k < n; k++) out.push({ p: i, s: p.s + (k * d) / n, e: p.s + ((k + 1) * d) / n });
  });
  return out;
}

/** Average-linkage grouping of unit prints by similarity; groups stop merging under `stop`. */
function group(X, stop) {
  const n = X.length, S = new Float32Array(n * n), size = new Array(n).fill(1), alive = new Array(n).fill(true);
  const mem = X.map((x, i) => [i]);
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) S[i * n + j] = S[j * n + i] = dot(X[i], X[j]);
  for (;;) {
    let bi = -1, bj = -1, bs = -Infinity;
    for (let i = 0; i < n; i++) if (alive[i]) for (let j = i + 1; j < n; j++) if (alive[j] && S[i * n + j] > bs) { bs = S[i * n + j]; bi = i; bj = j; }
    if (bi < 0 || bs < stop) break;
    for (let k = 0; k < n; k++) if (alive[k] && k !== bi && k !== bj) {
      const v = (size[bi] * S[bi * n + k] + size[bj] * S[bj * n + k]) / (size[bi] + size[bj]);
      S[bi * n + k] = S[k * n + bi] = v;
    }
    size[bi] += size[bj]; alive[bj] = false; mem[bi].push(...mem[bj]); mem[bj] = null;
  }
  return mem.filter(Boolean);
}

const sims = (u, voices) => voices.map(v => dot(u, v.c));
function best2(sc) {
  let b1 = -1, b2 = -1;
  sc.forEach((s, k) => { if (b1 < 0 || s > sc[b1]) { b2 = b1; b1 = k; } else if (b2 < 0 || s > sc[b2]) b2 = k; });
  return { b1, b2, s1: sc[b1] ?? -1, s2: b2 >= 0 ? sc[b2] : -1 };
}

/**
 * Who speaks when. `printer(spans)` resolves to one unit voice print (Float32Array) per [s, e].
 * Returns the pieces (split where the voice changes: such parts have `split`, and `join` when they
 * start where the part before ends; a quiet one has `by`, the voice of the speech that runs into
 * it with no pause, when that is one voice), and for each piece `{ sims, v }`: its similarity to each voice
 * and its voice (-1: none, under MIN or no clear voice); `voices` (`{ c, dur }`: the mean print
 * and the speech time of each); and `reach` (edgeReach). `onProgress(f)` gets 0..1.
 */
export async function findVoices(pieces, printer, onProgress, opt = {}) {
  const segs = voiceSegments(pieces);
  if (segs.length < 2) return null;
  const P = [];
  for (let k = 0; k < segs.length; k += 16) {
    P.push(...await printer(segs.slice(k, k + 16).map(g => [g.s, g.e])));
    onProgress?.(0.45 * P.length / segs.length);
  }
  // group a sample spread over the whole video; the other segments join the nearest group
  const step = Math.max(1, segs.length / V.MAXC), pick = [];
  for (let x = 0; x < segs.length; x += step) pick.push(Math.floor(x));
  const groups = group(pick.map(i => P[i]), V.STOP).map(g => g.map(k => pick[k]));
  const dur = g => segs[g].e - segs[g].s;
  let voices = groups.map(g => ({ c: mean(g.map(i => P[i]), g.map(dur)), dur: g.reduce((a, i) => a + dur(i), 0) }))
    .filter(v => v.dur >= 2).sort((a, b) => b.dur - a.dur);
  if (!voices.length) return null;
  // a third voice needs a share of the speech (THIRD): a small group kept as a voice made the
  // interpreter's pieces near it unclear (so kept), and once turned who is who around
  const heard = voices.reduce((a, v) => a + v.dur, 0);
  const small = voices.filter((v, k) => k >= 2 && v.dur < V.THIRD * heard);
  voices = voices.filter(v => !small.includes(v));
  // every segment to its nearest voice, then each voice's print again from all of its segments
  const near = P.map(u => best2(sims(u, voices)));
  voices = voices.map((v, k) => {
    const mine = near.map((x, i) => i).filter(i => near[i].b1 === k && near[i].s1 - near[i].s2 >= V.CLEAR);
    const d = mine.reduce((a, i) => a + dur(i), 0);
    return mine.length ? { c: mean(mine.map(i => P[i]), mine.map(dur)), dur: d } : v;
  });
  const lab = P.map(u => {
    const sc = sims(u, voices), { b1, s1, s2 } = best2(sc);
    // a segment nearer a small group than to either voice: clear only by a wider margin (ODD)
    const odd = small.some(v => dot(u, v.c) > s1);
    return { v: s1 - s2 >= (odd ? V.ODD : V.CLEAR) ? b1 : -1 };
  });
  const check = separation(P, lab.map(x => x.v), voices, segs.map((g, i) => dur(i)));
  // voices that aren't real (see separation) split nothing and decide nothing
  if (!real(check)) return { pieces: pieces.map(p => ({ ...p })), info: pieces.map(() => ({ sims: null, v: -1 })), voices, check, segments: segs.length };

  const out = [], info = [];
  const bySeg = new Map();
  segs.forEach((g, i) => { if (!bySeg.has(g.p)) bySeg.set(g.p, []); bySeg.get(g.p).push(i); });
  let done = 0;
  const nPieces = bySeg.size;
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i], idx = bySeg.get(i);
    if (!idx) { out.push({ ...p }); info.push({ sims: null, v: -1 }); continue; }
    // changes: two clear segments in a row with different voices. A change is kept when its two
    // windows differ enough and the parts it makes, each heard whole, are clearly the two voices
    const marks = [p.s];
    let prev = null;
    for (const k of idx) {
      const L = lab[k];
      if (L.v < 0) continue;
      if (prev != null && lab[prev].v !== L.v) {
        const a = lab[prev].v, b = L.v, ca = voices[a].c, cb = voices[b].c;
        const from = marks.at(-1);
        const ch = await placeChange(printer, p, Math.max((segs[prev].s + segs[prev].e) / 2, from + V.PART), (segs[k].s + segs[k].e) / 2, ca, cb);
        if (ch && ch.c >= V.CONTRAST) {
          const [ul, ur] = await printer([[from, ch.t], [ch.t, p.e]]);
          if (dot(ul, ca) - dot(ul, cb) >= V.PARTM && dot(ur, cb) - dot(ur, ca) >= V.PARTM) marks.push(ch.t);
        }
      }
      prev = k;
    }
    marks.push(p.e);
    if (marks.length <= 2) {
      const u = mean(idx.map(k => P[k]), idx.map(dur)), sc = sims(u, voices), { b1, s1, s2 } = best2(sc);
      out.push({ ...p }); info.push({ sims: sc, v: s1 - s2 >= V.CLEAR ? b1 : -1 });
    } else {
      const parts = marks.slice(0, -1).map((s, j) => [s, marks[j + 1]]);
      const U = await printer(parts);
      parts.forEach(([s, e], j) => {
        const sc = sims(U[j], voices), { b1, s1, s2 } = best2(sc);
        // `join`: starts where the part before it ends, at a voice change (no pause between them)
        out.push({ ...p, s, e, split: true, join: j > 0 });
        info.push({ sims: sc, v: s1 - s2 >= V.CLEAR ? b1 : -1 });
      });
    }
    if (++done % 16 === 0) onProgress?.(0.45 + 0.1 * done / nPieces);
  }
  // where the voices mix, frame by frame (relabel); then the reach across each hand-off. The reach
  // only moves edges outwards: if tracing it fails, the rest still stands
  // (if it fails, a phone short of memory, the voices found so far still stand)
  let rl = { pieces: out, info };
  try { rl = await relabel(out, info, voices, printer, f => onProgress?.(0.55 + 0.3 * f), opt); } catch (e) {
    if (e?.cancelled != null) throw e;
  }
  let reach = {};
  try { reach = await edgeReach(rl.pieces, rl.info, voices, printer, f => onProgress?.(0.85 + 0.15 * f)); } catch (e) {
    if (e?.cancelled != null) throw e;
  }
  // a quiet piece is most often the soft end or start of the speech it touches: `by`, the voice of
  // the pieces that run into it with no pause, when that is one voice (isInterp)
  rl.pieces.forEach((p, i) => {
    if (!p.quiet) return;
    const by = new Set([i - 1, i + 1].filter(j => rl.pieces[j] && !rl.pieces[j].quiet && rl.info[j].v >= 0
      && Math.max(rl.pieces[j].s - p.e, p.s - rl.pieces[j].e) < V.HAND).map(j => rl.info[j].v));
    if (by.size === 1) p.by = [...by][0];
  });
  return { pieces: rl.pieces, info: rl.info, voices, check, segments: segs.length, reach };
}

/**
 * Each stretch of speech where the voices mix (pieces of more than one voice, one no voice is clear
 * for, or one that is its voice by less than LNEAR), heard again frame by frame: a print of LWIN s every LHOP s, and the voices of the
 * frames chosen together (Viterbi) to fit the prints best, each change of voice from one frame to the
 * next costing LTAU. A piece in which the frames' voice changes is split there (parts of LPART s or
 * more); each part's voice is the one its frames are nearest to on average, when that is clear by
 * V.CLEAR. Stretches of one clear voice are left as they are. Returns `{ pieces, info }` as
 * findVoices' (`split`, `join` on the parts).
 */
export async function relabel(pieces, info, voices, printer, onProgress, opt = {}) {
  const C = voices.map(v => v.c), K = C.length;
  const runs = [];
  pieces.forEach((p, i) => { const l = runs.at(-1); if (l && p.s - l.e < V.LGAP) { l.e = Math.max(l.e, p.e); l.idx.push(i); } else runs.push({ s: p.s, e: p.e, idx: [i] }); });
  const near = i => { if (!info[i].sims) return false; const { s1, s2 } = best2(info[i].sims); return s1 - s2 < V.LNEAR; };
  const mixed = run => {
    const vs = new Set(run.idx.map(i => info[i].v));
    return K >= 2 && run.e - run.s >= V.LMIN && (vs.size > 1 || vs.has(-1) || run.idx.some(near));
  };
  // at most `frames` frames in all (opt.frames, else V.LMAXF): they go to the stretches that need
  // them most (the most of their time no voice is clear for, then the most changes of voice a
  // second), each heard at full detail; the others stay as they are (frames further apart all
  // over were tried, and were worse than none)
  const need = run => {
    let unclear = 0, changes = 0;
    run.idx.forEach((i, j) => {
      if (info[i].v < 0) unclear += pieces[i].e - pieces[i].s;
      if (j && info[i].v !== info[run.idx[j - 1]].v) changes++;
    });
    return (unclear + 0.5 * changes) / (run.e - run.s);
  };
  const budget = opt.frames ?? V.LMAXF, chosen = new Set();
  let used = 0;
  const cands = runs.filter(mixed).map(run => ({ run, n: Math.ceil((run.e - run.s) / V.LHOP), q: need(run) })).sort((x, y) => y.q - x.q);
  for (const c of cands) {
    if (used + c.n <= budget) { chosen.add(c.run); used += c.n; }
  }
  const frames = [];
  for (let r = 0; r < runs.length; r++) {
    const run = runs[r];
    if (!chosen.has(run)) continue;
    const ts = [];
    for (let t = run.s + V.LHOP / 2; t < run.e; t += V.LHOP) ts.push(t);
    if (!ts.length) continue;
    // (each print is at least LMIN long: near a stretch's edge it reaches further in)
    const spans = ts.map(t => {
      let a = Math.max(run.s, t - V.LWIN / 2), b = Math.min(run.e, t + V.LWIN / 2);
      if (b - a < V.LMIN) { if (a === run.s) b = Math.min(run.e, a + V.LMIN); else a = Math.max(run.s, b - V.LMIN); }
      return [a, b];
    });
    const S = [];
    for (let k = 0; k < spans.length; k += 16) {
      for (const u of await printer(spans.slice(k, k + 16))) S.push(C.map(c => dot(u, c)));
      onProgress?.((r + Math.min(1, (k + 16) / spans.length)) / runs.length);
    }
    // the best path through the frames' voices
    const n = ts.length, back = [];
    let cur = S[0].slice();
    for (let j = 1; j < n; j++) {
      const nx = new Array(K), bk = new Array(K);
      for (let k = 0; k < K; k++) {
        let best = -Infinity, bi = 0;
        for (let q = 0; q < K; q++) { const v = cur[q] - (q === k ? 0 : V.LTAU); if (v > best) { best = v; bi = q; } }
        nx[k] = best + S[j][k]; bk[k] = bi;
      }
      back.push(bk); cur = nx;
    }
    let k = cur.indexOf(Math.max(...cur));
    const path = new Array(n);
    path[n - 1] = k;
    for (let j = n - 1; j > 0; j--) { k = back[j - 1][k]; path[j - 1] = k; }
    ts.forEach((t, j) => frames.push({ t, v: path[j], s: S[j] }));
    onProgress?.((r + 1) / runs.length);
  }
  onProgress?.(1);
  const out = [], inf = [];
  let f0 = 0;
  pieces.forEach((p, i) => {
    while (f0 < frames.length && frames[f0].t < p.s) f0++;
    const F = [];
    for (let j = f0; j < frames.length && frames[j].t < p.e; j++) F.push(frames[j]);
    if (!F.length) { out.push({ ...p }); inf.push(info[i]); return; }
    const cuts = [p.s];
    for (let j = 1; j < F.length; j++) {
      if (F[j].v === F[j - 1].v) continue;
      const t = (F[j].t + F[j - 1].t) / 2;
      if (t - cuts.at(-1) >= V.LPART && p.e - t >= V.LPART) cuts.push(t);
    }
    cuts.push(p.e);
    for (let j = 0; j + 1 < cuts.length; j++) {
      const a = cuts[j], b = cuts[j + 1], G = F.filter(f => f.t >= a && f.t < b);
      const sims = C.map((_, q) => G.reduce((x, f) => x + f.s[q], 0) / (G.length || 1));
      const { b1, s1, s2 } = best2(sims);
      out.push(cuts.length > 2 ? { ...p, s: a, e: b, split: true, join: j > 0 || !!p.join } : { ...p });
      inf.push({ sims, v: s1 - s2 >= V.CLEAR ? b1 : -1 });
    }
  });
  return { pieces: out, info: inf };
}

/**
 * How far each voice reaches across each hand-off: pieces i and i+1 of two different clear voices
 * with less than HAND seconds between them (with a longer pause, one voice has stopped before the
 * other starts, and the edges there need no trace). From the piece's edge outwards in RSTEP steps, prints
 * of RWIN seconds centred there, while that piece's voice still beats the other one; the
 * reach ends halfway between the last such point and the first where the other voice wins (or
 * RWIN/2 past the last, at REACH). Returns { [i]: { fwd, back } }: `fwd`, where the voice of piece i
 * stops being heard after its end (>= its end); `back`, where the voice of piece i+1 starts being
 * heard before its start (<= its start). Only the side that is kept will use it (placeEdges).
 */
export async function edgeReach(pieces, info, voices, printer, onProgress) {
  const out = {};
  const end = pieces.at(-1)?.e ?? 0;
  const trace = async (x, dir, mine, other, limit) => {
    let last = null, first = null;
    for (let t = x; dir > 0 ? t <= Math.min(limit, x + V.REACH) + 1e-6 : t >= Math.max(limit, x - V.REACH) - 1e-6; t += dir * V.RSTEP) {
      const [u] = await printer([[Math.max(0, t - V.RWIN / 2), Math.min(end, t + V.RWIN / 2)]]);
      if (dot(u, mine) - dot(u, other) > -V.RTOL) last = t;
      else { first = t; break; }
    }
    if (last == null) return x;
    const c = first != null ? (last + first) / 2 : last + dir * V.RWIN / 2;
    return dir > 0 ? Math.max(x, c) : Math.min(x, c);
  };
  for (let i = 0; i + 1 < pieces.length; i++) {
    const p = pieces[i], q = pieces[i + 1], a = info[i].v, b = info[i + 1].v;
    if (q.s - p.e >= V.HAND || a < 0 || b < 0 || a === b) continue;
    out[i] = {
      fwd: await trace(p.e, 1, voices[a].c, voices[b].c, q.e),
      back: await trace(q.s, -1, voices[b].c, voices[a].c, p.s),
    };
    if (i % 8 === 0) onProgress?.(i / pieces.length);
  }
  onProgress?.(1);
  return out;
}

const real = c => !!c && c.sep >= V.SEP && c.agree >= V.AGREE && c.share >= V.SHARE;

/** Whether the voices are real: each segment against its own voice made without it, and against
 *  the nearest other voice. `agree`: the share nearer its own; `sep`: how far apart the two are
 *  (twice the median difference over its spread); `share`: the share of the speech with a clear
 *  voice. Prints that mean nothing give a low share (the few that group by chance can look apart). */
function separation(P, v, voices, w) {
  const all = w.reduce((a, b) => a + b, 0), clear = v.reduce((a, k, i) => a + (k >= 0 ? w[i] : 0), 0);
  const share = all ? clear / all : 0;
  if (voices.length < 2) return { agree: 0, sep: 0, share };
  const sum = voices.map(() => new Float32Array(V.DIM));
  v.forEach((k, i) => { if (k >= 0) for (let d = 0; d < V.DIM; d++) sum[k][d] += P[i][d] * w[i]; });
  const q = [];
  v.forEach((k, i) => {
    if (k < 0) return;
    const own = unit(sum[k].map((x, d) => x - P[i][d] * w[i]));
    let other = -1;
    voices.forEach((x, j) => { if (j !== k) other = Math.max(other, dot(P[i], x.c)); });
    q.push(dot(P[i], own) - other);
  });
  if (q.length < 4) return { agree: 0, sep: 0, share };
  const ord = [...q].sort((a, b) => a - b), med = ord[ord.length >> 1];
  const m = q.reduce((a, b) => a + b, 0) / q.length;
  const sd = Math.sqrt(q.reduce((a, b) => a + (b - m) ** 2, 0) / q.length) || 1e-6;
  return { agree: q.filter(x => x > 0).length / q.length, sep: (2 * med) / sd, share };
}

/** Where between a and b the voice changes from ca to cb: the point with the most contrast between a
 *  window before it and one after it, in 0.1 s steps and then 0.05 s around the best. */
async function placeChange(printer, p, a, b, ca, cb) {
  const score = async ts => {
    const spans = [];
    for (const t of ts) spans.push([Math.max(p.s, t - V.WIN), t], [t, Math.min(p.e, t + V.WIN)]);
    const U = await printer(spans);
    return ts.map((t, j) => (dot(U[2 * j], ca) - dot(U[2 * j], cb)) + (dot(U[2 * j + 1], cb) - dot(U[2 * j + 1], ca)));
  };
  const ok = t => t - p.s >= V.PART && p.e - t >= V.PART;
  const coarse = [];
  for (let t = a; t <= b + 1e-6; t += 0.1) if (ok(t)) coarse.push(t);
  if (!coarse.length) { const t = (a + b) / 2; if (ok(t)) coarse.push(t); else return null; }
  const sc = await score(coarse);
  let k = sc.indexOf(Math.max(...sc));
  const fine = [coarse[k] - 0.05, coarse[k] + 0.05].filter(ok);
  const sf = fine.length ? await score(fine) : [];
  const all = [...coarse.map((t, j) => [t, sc[j]]), ...fine.map((t, j) => [t, sf[j]])].sort((x, y) => y[1] - x[1]);
  return { t: all[0][0], c: all[0][1] };
}

/**
 * Each voice's language, from the pieces of it Whisper is sure of, and what that changes. `cal` is
 * calibrate()'s result for `pieces`; `vo` is findVoices()'s. Returns `on: false` when the voices
 * can't help (not clearly apart, or fewer than two languages named), else `{ names, items, changed, time, agree }`: `items`
 * are cal.items with each piece's language set by its voice where that voice is named and clear
 * (`voice: true`), `unsure` where a weak voice disagrees with Whisper, and `both` where two voices
 * of different languages are heard at once.
 */
export function voiceLangs(pieces, cal, vo) {
  if (!vo || cal.langs.length < 2) return null;
  if (!real(vo.check)) return { on: false, check: vo.check };
  const dur = pieces.map(p => p.e - p.s);
  const [A, B] = cal.langs;
  // each voice's sure speech in each language, and how it leans over all its pieces, sure or not
  const st = vo.voices.map((v, k) => {
    const tally = {};
    let n = 0, lean = 0, w = 0;
    vo.info.forEach((x, i) => {
      const it = cal.items[i];
      if (x.v !== k) return;
      w += dur[i]; lean += dur[i] * (it.lang === A ? 1 : it.lang === B ? -1 : 0) * Math.min(2, it.margin);
      if (it.unsure) return;
      tally[it.lang] = (tally[it.lang] || 0) + dur[i];
      n++;
    });
    const tot = Object.values(tally).reduce((a, b) => a + b, 0);
    return { tally, n, tot, lean: w ? lean / w : 0, of: l => (tot ? (tally[l] || 0) / tot : 0) };
  });
  const names = st.map(s => {
    const [lang, t] = Object.entries(s.tally).sort((a, b) => b[1] - a[1])[0] || [null, 0];
    if (s.n < V.NAMEN || !s.tot) return null;
    return t / s.tot >= V.NAME ? lang : 'mixed';
  });
  if (new Set(names.filter(l => l && l !== 'mixed')).size < 2) {
    // Whisper is often wrong on one speaker (a small model, an accent, the interpreter heard under
    // them): name the two voices that lean the most apart, when each is still mostly its language
    const ok = st.map((s, k) => k).filter(k => st[k].n >= V.NAMEN);
    if (ok.length >= 2) {
      const a = ok.reduce((m, k) => (st[k].lean > st[m].lean ? k : m)), b = ok.reduce((m, k) => (st[k].lean < st[m].lean ? k : m));
      if (st[a].lean - st[b].lean >= V.RGAP && st[a].of(A) >= V.RNAME && st[b].of(B) >= V.RNAME) { names[a] = A; names[b] = B; }
    }
  }
  const named = [...new Set(names.filter(l => l && l !== 'mixed'))];
  if (named.length < 2) return { on: false, names };
  // how often a sure piece's language is its voice's (the check that the voices go with the languages)
  let agreeN = 0, agreeT = 0;
  vo.info.forEach((x, i) => {
    const it = cal.items[i];
    if (x.v < 0 || it.unsure || !names[x.v] || names[x.v] === 'mixed') return;
    agreeT++; if (names[x.v] === it.lang) agreeN++;
  });
  const agree = agreeT ? agreeN / agreeT : 0;
  if (agree < V.NAME) return { on: false, names, agree };
  // the language a set of similarities points to, and by how much it beats the next language
  const langOf = sc => {
    const by = {};
    sc.forEach((s, k) => { const l = names[k]; if (l && l !== 'mixed' && !(by[l] >= s)) by[l] = s; });
    const r = Object.entries(by).sort((a, b) => b[1] - a[1]);
    return r.length ? { lang: r[0][0], m: r[0][1] - (r[1]?.[1] ?? -1) } : null;
  };
  const items = cal.items.map(it => ({ ...it })), changed = [];
  vo.info.forEach((x, i) => {
    const it = items[i];
    // two voices at once: the kept language is in it, whichever that is (both languages' voices
    // close, and neither clearly closer)
    const by = {};
    if (x.sims && x.v < 0) x.sims.forEach((sc, k) => { const l = names[k]; if (l && l !== 'mixed' && !(by[l] >= sc)) by[l] = sc; });
    const top = Object.values(by).sort((a, b) => b - a);
    if (top.length >= 2 && top[1] >= V.BOTH && top[0] - top[1] < V.CLEAR) { it.both = true; changed.push(i); return; }
    if (!x.sims || x.v < 0 || !names[x.v] || names[x.v] === 'mixed') {
      // no voice, or a voice that speaks both: Whisper's answer stays; but a piece split from a mixed
      // one has Whisper's answer of the whole: it becomes a question unless its voice is clear
      if (pieces[i].split && !it.unsure) { it.unsure = true; changed.push(i); }
      return;
    }
    const L = langOf(x.sims);
    if (L && L.m >= V.CLEAR) {
      if (it.lang !== L.lang || it.unsure || pieces[i].split) changed.push(i);
      it.lang = L.lang; it.unsure = false; it.voice = true;
    } else if (L && L.lang !== it.lang && !it.unsure) { it.unsure = true; changed.push(i); }
  });
  const tot = dur.reduce((a, b) => a + Math.max(0.05, b), 0), time = Object.fromEntries(cal.langs.map(l => [l, 0]));
  items.forEach((it, i) => { time[it.lang] = (time[it.lang] ?? 0) + Math.max(0.05, dur[i]) / tot; });
  return { on: true, names, agree, items, changed, time };
}

/** Who the main speaker is and who interprets, from the turns alone (no words): an interpreter
 *  waits for each sentence to end and comes in almost at once, while the speaker pauses to think
 *  and breathe before going on; and each translation is about as long as the sentence just before
 *  it (the interpreter says the same thing, right after). */
export const ROLE = {
  JOIN: 1.0,   // pieces of one voice this close together are one turn (s)
  MIN: 0.4,    // turns shorter than this are left out of the count (an "amém", a breath) (s)
  LO: -0.5,    // a gap before a turn counts from this (an overlap) ...
  HI: 1.5,     // ... up to this (s)
  W: 0.3,      // the score: the difference of the mean gaps over this (s) ...
  L: 0.3,      // ... plus the difference of the length pairings over this
  SURE: 1.5,   // sure when the score is at least this, both clues point the same way, and ...
  N: 5,        // ... there are at least this many hand-offs each way
};

const avg = x => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : 0);
function corr(x, y) {
  if (x.length < 3) return 0;
  const mx = avg(x), my = avg(y);
  let sxy = 0, sxx = 0, syy = 0;
  for (let k = 0; k < x.length; k++) { sxy += (x[k] - mx) * (y[k] - my); sxx += (x[k] - mx) ** 2; syy += (y[k] - my) ** 2; }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
}

/**
 * The main speaker and the interpreter among findVoices()'s voices: the two heard the most. Two
 * clues, scored together: the main speaker waits longer before going on after the other (the mean
 * gap before its turns), and the interpreter's turns are as long as the speaker's just before them
 * (the lengths of each turn and the next correlate, that way round). `sure` when the score is high,
 * both clues agree and there are enough hand-offs; else the guess still stands, but should be
 * checked. Who speaks first says nothing: a clip often opens on the interpreter finishing what was
 * said before it. Returns null with fewer than two voices.
 */
export function findRoles(pieces, vo) {
  if (!vo?.voices || vo.voices.length < 2) return null;
  const talk = vo.voices.map(() => 0);
  vo.info.forEach((x, i) => { if (x.v >= 0) talk[x.v] += pieces[i].e - pieces[i].s; });
  const [a, b] = talk.map((t, k) => [t, k]).sort((x, y) => y[0] - x[0]).map(x => x[1]);
  if (!talk[b]) return null;
  // the turns of the two: runs of one voice; very short ones left out, then runs joined again
  const runs = (list, get) => {
    const T = [];
    for (const x of list) {
      const { v, s, e, d } = get(x), l = T.at(-1);
      if (l && l.v === v && s - l.e < ROLE.JOIN) { l.e = Math.max(l.e, e); l.d += d; } else T.push({ v, s, e, d });
    }
    return T;
  };
  const pcs = pieces.map((p, i) => ({ v: vo.info[i].v, s: p.s, e: p.e, d: p.e - p.s })).filter(x => x.v === a || x.v === b);
  const T = runs(runs(pcs, x => x).filter(t => t.d >= ROLE.MIN), x => x);
  const gaps = { [a]: [], [b]: [] }, pairs = { [a]: [[], []], [b]: [[], []] };
  for (let k = 1; k < T.length; k++) {
    if (T[k].v === T[k - 1].v) continue;
    gaps[T[k].v].push(Math.min(ROLE.HI, Math.max(ROLE.LO, T[k].s - T[k - 1].e)));
    // the turn before and this one, as if the one before were the original and this its translation
    pairs[T[k - 1].v][0].push(T[k - 1].d); pairs[T[k - 1].v][1].push(T[k].d);
  }
  const wait = { [a]: avg(gaps[a]), [b]: avg(gaps[b]) };
  const lead = { [a]: corr(...pairs[a]), [b]: corr(...pairs[b]) };
  const score = (wait[a] - wait[b]) / ROLE.W + (lead[a] - lead[b]) / ROLE.L;
  const main = score >= 0 ? a : b, interp = main === a ? b : a;
  const dw = wait[main] - wait[interp], dl = lead[main] - lead[interp];
  const enough = gaps[a].length >= ROLE.N && gaps[b].length >= ROLE.N;
  const sure = enough && Math.abs(score) >= ROLE.SURE && dw > 0 && dl > 0;
  return { main, interp, sure, score: Math.abs(score), wait: [wait[main], wait[interp]], lead: [lead[main], lead[interp]], turns: T.length, handoffs: [gaps[main].length, gaps[interp].length] };
}

/**
 * The cut by person: which pieces stay before bridge() (analyze.js). Everything but the
 * interpreter: the main speaker in any language, a piece no voice is clear for, a third voice (better
 * a few words too many than one of the speaker's lost); a quiet piece (segment.js) goes only when
 * its print is clearly nearer the interpreter (V.QUIET), or nearer by V.CLEAR when only the
 * interpreter's speech runs into it (`by`). `roles` as findRoles() returns them (main and interp may
 * have been swapped by the user).
 */
export function personKeep(pieces, vo, roles) {
  return pieces.map((p, i) => !isInterp(p, vo.info[i], roles));
}

/** Whether the cut by person takes piece p (with its voice info x) for the interpreter's. */
export function isInterp(p, x, roles) {
  if (!roles || !x) return false;
  if (p?.quiet) return !!(x.sims && x.sims[roles.interp] - x.sims[roles.main] >= (p.by === roles.interp ? V.CLEAR : V.QUIET));
  return x.v === roles.interp;
}

/** A few seconds of voice k to play on the confirmation card: the middle of its longest clear
 *  piece, at most `len` seconds; null when the voice has none. */
export function voiceSample(pieces, vo, k, len = 3) {
  // the longest clear piece of that voice, one the energy found before a quiet one (too soft to hear)
  let best = null;
  const better = (p, b) => !b || (!!b.quiet && !p.quiet) || (!!b.quiet === !!p.quiet && p.e - p.s > b.e - b.s);
  pieces.forEach((p, i) => { if (vo.info[i]?.v === k && better(p, best)) best = p; });
  if (!best) return null;
  const m = (best.s + best.e) / 2, h = Math.min(len / 2, (best.e - best.s) / 2);
  return [m - h, m + h];
}
