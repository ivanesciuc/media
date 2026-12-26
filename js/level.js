// The preview's volume, as the final file's: its loudness measured the way ffmpeg's loudnorm
// measures the file (ITU-R BS.1770: K-weighting, 400 ms blocks every 100 ms, gated at -70 LUFS and
// 10 LU under the mean) and brought to the same -14 LUFS.
// energies() reads the preview's copy of the sound once (K-weighted energy every 10 ms, 1.4 MB an
// hour); loudness() then gives the loudness of any cut of it in a moment, so the level follows each
// edit. The copy is one channel heard on both, so it is measured as two channels of the same sound.

/** A biquad's coefficients, [b0, b1, b2, a0, a1, a2]. */
const bq = (b0, b1, b2, a0, a1, a2) => [b0, b1, b2, a0, a1, a2];

/** The two K-weighting filters at rate R (the formulas of libebur128, which ffmpeg uses). */
function kWeighting(R) {
  let f0 = 1681.974450955533, Q = 0.7071752369554196, K = Math.tan(Math.PI * f0 / R);
  const Vh = 10 ** (3.999843853973347 / 20), Vb = Vh ** 0.4996667741545416, a0 = 1 + K / Q + K * K;
  const pre = bq((Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0, 1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0);
  f0 = 38.13547087602444; Q = 0.5003270373238773; K = Math.tan(Math.PI * f0 / R);
  const d = 1 + K / Q + K * K;
  return [pre, bq(1, -2, 1, 1, 2 * (K * K - 1) / d, (1 - K / Q + K * K) / d)];
}

/** ffmpeg's `equalizer` (t=q) and `highshelf` (t=q) as biquads at rate R (af_biquads.c). */
export function peaking(R, f, q, g) {
  const A = 10 ** (g / 40), w = 2 * Math.PI * f / R, al = Math.sin(w) / (2 * q), c = Math.cos(w);
  return bq(1 + al * A, -2 * c, 1 - al * A, 1 + al / A, -2 * c, 1 - al / A);
}
export function highshelf(R, f, q, g) {
  const A = 10 ** (g / 40), w = 2 * Math.PI * f / R, al = Math.sin(w) / (2 * q), c = Math.cos(w), be = 2 * Math.sqrt(A);
  return bq(A * ((A + 1) + (A - 1) * c + be * al), -2 * A * ((A - 1) + (A + 1) * c), A * ((A + 1) + (A - 1) * c - be * al),
    (A + 1) - (A - 1) * c + be * al, 2 * ((A - 1) - (A + 1) * c), (A + 1) - (A - 1) * c - be * al);
}
/** The tone part of the voice chain (ffmpeg.js VOICE) undone: the same filters with the opposite
 *  gain, which is each one's exact inverse. For the preview without the clean-up (its copy of the
 *  sound has it): what stays is the 90 Hz high-pass and the gate. */
export const undoVoice = R => [peaking(R, 250, 1.2, 3), peaking(R, 3200, 1.0, -3), highshelf(R, 8000, 0.5, -1.5)];

/** Runs biquads in turn over x in place (direct form I, in doubles); `st` carries each one's state
 *  from one part of the sound to the next. */
function filter(x, chain, st = chain.map(() => [0, 0, 0, 0])) {
  chain.forEach(([b0, b1, b2, a0, a1, a2], j) => {
    const B0 = b0 / a0, B1 = b1 / a0, B2 = b2 / a0, A1 = a1 / a0, A2 = a2 / a0, s = st[j];
    let [x1, x2, y1, y2] = s;
    for (let i = 0; i < x.length; i++) {
      const v = x[i], y = B0 * v + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2;
      x2 = x1; x1 = v; y2 = y1; y1 = y;
      x[i] = y;
    }
    s[0] = x1; s[1] = x2; s[2] = y1; s[3] = y2;
  });
}

export const HOP = 0.01;

/**
 * The K-weighted energy (mean square, full scale 1) of pcm {rate, data: Int16Array} every 10 ms,
 * scaled by `scale`, with `pre` biquads first (undoVoice). Works through the sound in parts, giving
 * the page a moment between them. {hop, e: Float32Array}
 */
export async function energies(pcm, { scale = 1, pre = null, signal } = {}) {
  const R = pcm.rate, D = pcm.data, H = Math.round(R * HOP), n = Math.floor(D.length / H);
  const e = new Float32Array(n);
  const chain = [...(pre ? pre(R) : []), ...kWeighting(R)], st = chain.map(() => [0, 0, 0, 0]);
  const k = scale / 32768, PART = 1000; // 10 s at a time
  const x = new Float64Array(PART * H);
  for (let c0 = 0; c0 < n; c0 += PART) {
    const m = Math.min(PART, n - c0), y = m === PART ? x : x.subarray(0, m * H);
    for (let i = 0, o = c0 * H; i < y.length; i++) y[i] = D[o + i] * k;
    filter(y, chain, st);
    for (let c = 0; c < m; c++) {
      let sum = 0;
      for (let i = c * H, end = i + H; i < end; i++) sum += y[i] * y[i];
      e[c0 + c] = sum / H;
    }
    if (signal?.aborted) return null;
    await new Promise(r => setTimeout(r, 0));
  }
  return { hop: HOP, e };
}

const lufs = z => -0.691 + 10 * Math.log10(2 * z); // one channel heard on two

/**
 * The integrated loudness (LUFS) of stretches segs [{s, e, qa?, qb?}] joined one after the other,
 * as loudnorm measures it, from energies(); silent before qa and after qb. null when there is
 * nothing to measure (under 400 ms, or nothing over -70 LUFS).
 */
export function loudness(K, segs) {
  if (!K?.e?.length || !segs?.length) return null;
  const E = K.e, h = K.hop, per = Math.round(0.1 / h);
  const sub = []; // the energy of each 100 ms of the joined cut
  let acc = 0, cnt = 0;
  for (const g of segs) {
    const a = g.qa ?? g.s, b = g.qb ?? g.e;
    for (let i = Math.round(g.s / h), i1 = Math.round(g.e / h); i < i1; i++) {
      const t = (i + 0.5) * h;
      acc += t >= a && t < b && i < E.length ? E[i] : 0;
      if (++cnt === per) { sub.push(acc / per); acc = 0; cnt = 0; }
    }
  }
  if (sub.length < 4) return null;
  const blocks = new Float64Array(sub.length - 3);
  for (let j = 0; j < blocks.length; j++) blocks[j] = (sub[j] + sub[j + 1] + sub[j + 2] + sub[j + 3]) / 4;
  const mean = (lo) => { let s = 0, n = 0; for (const z of blocks) if (z > lo) { s += z; n++; } return n ? s / n : 0; };
  const abs = 10 ** ((-70 + 0.691) / 10) / 2; // -70 LUFS as an energy
  const m = mean(abs);
  if (!m) return null;
  const rel = Math.max(abs, m / 10); // 10 LU under
  return lufs(mean(rel));
}

/** For tests: the same in one go over a Float32Array (full scale 1) at rate R. */
export function measure(x, R) {
  const y = Float64Array.from(x);
  filter(y, kWeighting(R));
  const H = Math.round(R * HOP), e = new Float32Array(Math.floor(y.length / H));
  for (let c = 0; c < e.length; c++) { let s = 0; for (let i = c * H; i < (c + 1) * H; i++) s += y[i] * y[i]; e[c] = s / H; }
  return { hop: HOP, e };
}
