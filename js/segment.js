// Speech segmentation: finds speech regions by energy, then splits them at short dips
// (breaths, hand-offs between speaker and interpreter) so each piece can be given a language.
// Pure functions: no DOM, used both in the browser worker and in Node tests.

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
