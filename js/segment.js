// Speech segmentation: finds speech regions by energy and by Silero VAD (a small speech detector
// that also hears quiet speech: a preacher who drops his voice, a line said away from the mic), then
// splits them at short dips (breaths, hand-offs between speaker and interpreter) so each piece can
// be given a voice. Pure functions: no DOM, used both in the browser worker and in Node tests.

export const SR = 16000;
const HOP = 160;            // 10 ms frames
const WIN = 400;            // 25 ms analysis window

export function energyDb(audio) {
  const n = Math.max(0, Math.floor((audio.length - WIN) / HOP) + 1);
  const db = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    const o = i * HOP;
    for (let j = 0; j < WIN; j++) { const v = audio[o + j]; s += v * v; }
    db[i] = 10 * Math.log10(s / WIN + 1e-10);
  }
  return db;
}

function smooth(x, r) {
  const out = new Float32Array(x.length);
  let acc = 0, cnt = 0;
  for (let i = 0; i < x.length + r; i++) {
    if (i < x.length) { acc += x[i]; cnt++; }
    if (i - 2 * r - 1 >= 0) { acc -= x[i - 2 * r - 1]; cnt--; }
    const c = i - r;
    if (c >= 0 && c < x.length) out[c] = acc / cnt;
  }
  return out;
}

function percentile(arr, p) {
  const a = Array.from(arr).sort((x, y) => x - y);
  if (!a.length) return -100;
  return a[Math.min(a.length - 1, Math.max(0, Math.round(p / 100 * (a.length - 1))))];
}

/** Speech regions [{s, e}] in seconds. */
export function speechRegions(audio, opt = {}) {
  const db = smooth(energyDb(audio), 3);
  const floor = percentile(db, 10), loud = percentile(db, 95);
  // threshold between the room floor and loud speech; works for quiet rooms and for live PA
  const thr = opt.thr ?? Math.max(floor + 6, floor + (loud - floor) * 0.35);
  const minGap = (opt.minGap ?? 0.18) * 100, minLen = (opt.minLen ?? 0.25) * 100;
  const regs = [];
  let start = -1;
  for (let i = 0; i <= db.length; i++) {
    const on = i < db.length && db[i] > thr;
    if (on && start < 0) start = i;
    if (!on && start >= 0) { regs.push([start, i]); start = -1; }
  }
  const merged = [];
  for (const r of regs) {
    const last = merged[merged.length - 1];
    if (last && r[0] - last[1] < minGap) last[1] = r[1]; else merged.push([...r]);
  }
  return {
    db, thr, floor, loud,
    regions: merged.filter(r => r[1] - r[0] >= minLen).map(([a, b]) => ({ s: Math.max(0, a * HOP / SR - 0.12), e: Math.min(audio.length / SR, b * HOP / SR + 0.12) })),
  };
}

/** Split each speech region at short dips (a breath, or the hand-off between speaker and
 *  interpreter) into pieces of at least `minPiece` seconds. Returns [{s, e}] in seconds. */
export function splitPieces(db, regions, opt = {}) {
  const depth = opt.depth ?? 6, minPiece = opt.minPiece ?? 0.7, minDip = (opt.minDip ?? 0.05) * 100;
  const out = [];
  for (const r of regions) {
    const a = Math.floor(r.s * 100), b = Math.min(db.length, Math.ceil(r.e * 100));
    const sm = smooth(db.subarray(a, b), 2);
    // local speech level: 75th percentile in a +-0.6 s neighbourhood
    const cuts = [];
    let i = 0;
    while (i < sm.length) {
      const lo = Math.max(0, i - 60), hi = Math.min(sm.length, i + 60);
      const level = percentile(sm.subarray(lo, hi), 75);
      if (sm[i] < level - depth) {
        let j = i, mi = i;
        while (j < sm.length && sm[j] < level - depth) { if (sm[j] < sm[mi]) mi = j; j++; }
        if (j - i >= minDip) cuts.push({ t: (a + mi) / 100, depth: level - sm[mi] });
        i = j;
      } else i++;
    }
    // pieces between cuts; drop the shallowest cut while a piece is too short
    let pts = cuts.filter(c => c.t - r.s >= minPiece * 0.5 && r.e - c.t >= minPiece * 0.5);
    for (;;) {
      const edges = [r.s, ...pts.map(c => c.t), r.e];
      let worst = -1;
      for (let k = 0; k < edges.length - 1; k++) {
        if (edges[k + 1] - edges[k] < minPiece) {
          // remove the shallower of the two cuts around this piece
          const left = k - 1 >= 0 ? pts[k - 1] : null, right = k < pts.length ? pts[k] : null;
          const pick = !left ? k : !right ? k - 1 : (left.depth < right.depth ? k - 1 : k);
          if (worst < 0) worst = pick;
        }
      }
      if (worst < 0 || !pts.length) break;
      pts.splice(worst, 1);
    }
    const edges = [r.s, ...pts.map(c => c.t), r.e];
    for (let k = 0; k < edges.length - 1; k++) out.push({ s: edges[k], e: edges[k + 1], cutBefore: k > 0 });
  }
  return out;
}

/** Silero VAD's speech probabilities (one every VAD.HOP s) as speech regions [{s, e}] in seconds:
 *  on at VAD.ON, off under VAD.OFF, short pauses closed, very short stretches dropped. */
export const VAD = {
  HOP: 0.032,   // one probability every 512 samples at 16 kHz
  ON: 0.5,      // speech starts when the probability reaches this ...
  OFF: 0.35,    // ... and ends when it falls under this
  MINLEN: 0.25, // shortest region kept (s)
  MINGAP: 0.2,  // a pause shorter than this joins two regions (s)
  PAD: 0.06,    // each region is widened this much on both sides (s)
};
export function vadRegions(probs, duration) {
  const R = [];
  let s = -1;
  for (let k = 0; k <= probs.length; k++) {
    const x = k < probs.length ? probs[k] : 0;
    if (s < 0 && x >= VAD.ON) s = k;
    else if (s >= 0 && x < VAD.OFF) { R.push([s * VAD.HOP, k * VAD.HOP]); s = -1; }
  }
  const M = [];
  for (const r of R) { if (M.length && r[0] - M.at(-1)[1] < VAD.MINGAP) M.at(-1)[1] = r[1]; else M.push([...r]); }
  return M.filter(([a, b]) => b - a >= VAD.MINLEN).map(([a, b]) => ({ s: Math.max(0, a - VAD.PAD), e: Math.min(duration, b + VAD.PAD) }));
}

/** The quiet speech: the parts of Silero's regions (vadRegions) outside every energy region, of
 *  `minLen` seconds or more. They become pieces of their own (`quiet`), beside the energy's pieces,
 *  which stay as they were. */
export function quietParts(energy, vad, minLen = 0.25) {
  const out = [];
  for (const r of vad) {
    let parts = [[r.s, r.e]];
    for (const g of energy) parts = parts.flatMap(([a, b]) => (g.e <= a || g.s >= b) ? [[a, b]] : [[a, Math.min(b, g.s)], [Math.max(a, g.e), b]].filter(([x, y]) => y > x));
    for (const [a, b] of parts) if (b - a >= minLen) out.push({ s: a, e: b, quiet: true });
  }
  return out;
}

/** The pieces of the energy's regions (splitPieces) and the quiet ones (quietParts), in order. */
export function allPieces(db, energy, vad) {
  return [...splitPieces(db, energy), ...(vad ? quietParts(energy, vad) : [])].sort((x, y) => x.s - y.s);
}
