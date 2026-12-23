// The review step: the original video over a timeline of the whole video, and a preview of the cut
// below it.
//
// The timeline works like a phone video editor's. The playhead stays in the middle and the track
// moves under it: swipe the track (or drag it with the mouse) to scrub, press play and it follows.
// The stretches that stay in the video are green bars over the audio's waveform, and their edges can
// be dragged to make them longer or shorter; letting go of an edge plays the moment around it. The
// video darkens wherever the cut leaves it out. Under the bars, a strip with the language of each
// piece (a tap on one switches that piece between kept and cut), red where Whisper is unsure (the
// question for it shows up when the playhead gets there), and the transcript's words when zoomed
// in. The part under the playhead is outlined: the keep / cut button changes all of it, and Split
// cuts it in two at the playhead first. A strip above shows the whole video at once.
//
// The timeline is drawn on canvases, so an hour-long sermon is as light as a minute; only the edge
// handles near the view are elements. The page gives the data through `api` (see app.js) and gets
// the user's edits back as {keep, s, e} stretches (applyEdits in analyze.js) and {split} points.

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const mmss = (t, tenths = true) => {
  t = Math.max(0, t);
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${String(m).padStart(2, '0')}:${tenths ? s.toFixed(1).padStart(4, '0') : String(Math.floor(s)).padStart(2, '0')}`;
};
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v != null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k.nodeType ? k : document.createTextNode(k));
  return e;
};
/** A rounded rectangle path. */
function rr(c, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

const TH = 116; // track height, CSS px
const LANE = { ruler: [0, 16], main: [20, 82], strip: [86, 98], words: [100, 114] };
const MAX_PPS = 400; // most zoomed in, pixels per second

// ---------------------------------------------------------------- where a video is

// Safari on iPhone, asked to seek before it has loaded any of the video, can leave that seek
// pending while the video plays: `seeking` stays true and `currentTime` keeps returning the seek's
// target for as long as that lasts (the timeline then stood still while the video played, and the
// preview never knew to skip the parts that are cut). So the editor seeks only once a video has a
// frame, and it also reads where a playing video is from the frames it shows
// (requestVideoFrameCallback), which a stuck seek can't hold back.

/** Seeks, and notes when: a seek the editor asked for has a moment to land. */
function moveTo(el, t, fast) {
  el._seekAt = performance.now();
  if (fast && typeof el.fastSeek === 'function') el.fastSeek(t); else el.currentTime = t;
}
/** Follows the frames a video shows: `clock.t` is the media time of the latest one. */
function frameClock(el) {
  const c = { t: null, at: 0, on: null };
  if (typeof el.requestVideoFrameCallback !== 'function') return c;
  const on = (now, md) => { c.t = md.mediaTime; c.at = performance.now(); el.requestVideoFrameCallback(on); c.on?.(md.mediaTime); };
  el.requestVideoFrameCallback(on);
  return c;
}
/** The media time of the frame on screen now, when the video says (else null). */
function framePos(el, clock) {
  const now = performance.now();
  return clock.t == null || now - clock.at > 400 ? null : clock.t + ((now - clock.at) / 1000) * (el.playbackRate || 1);
}
/** Where a playing video is: currentTime, unless the video says it is still seeking well after the
 *  editor last asked it to (or without being asked) while its frames come from elsewhere. */
function playPos(el, clock) {
  if (el._to != null) return el._to; // started, and about to be moved there (playFrom)
  const ct = el.currentTime, now = performance.now();
  if (!el.seeking || clock.t == null || now - clock.at > 400) return ct;
  if (now - (el._seekAt ?? -1e9) < 1200) return ct; // a seek that is landing: where it was sent
  const ft = framePos(el, clock);
  return Math.abs(ft - ct) > 0.25 ? ft : ct;
}
/** Plays from t. A video with no frame yet (an iPhone loads nothing before the first play) is
 *  started first and moved once it plays, muted until then if `quiet`. */
function playFrom(el, t, quiet) {
  const go = el._go = {}; // a newer play, or a pause, makes this one's wait moot
  el._to = null;
  if (el.readyState >= 2) {
    if (Math.abs(el.currentTime - t) > 0.05) moveTo(el, t);
    el.play().catch(() => {});
    return;
  }
  if (quiet) el.muted = true;
  el._to = t;
  const loud = () => { if (quiet && el._go === go) el.muted = false; };
  el.addEventListener('playing', () => {
    if (el._go !== go) return;
    el._to = null;
    if (Math.abs(el.currentTime - t) > 0.05) moveTo(el, t);
    if (el.seeking) el.addEventListener('seeked', loud, { once: true }); else loud();
    setTimeout(loud, 1500);
  }, { once: true });
  el.addEventListener('pause', () => { if (el._go === go) { el._go = null; el._to = null; if (quiet) el.muted = false; } }, { once: true });
  el.play().catch(() => { if (el._go === go) { el._go = null; el._to = null; if (quiet) el.muted = false; } });
}
// a media fragment makes Safari on iPhone show the first frame before anything plays
const firstFrame = u => (u && !u.includes('#') ? u + '#t=0.001' : u);

export function createEditor(api) {
  const $ = id => document.getElementById(id);
  const v = $('edVideo'), track = $('edTrack'), inner = $('edInner'), cv = $('edCanvas'), ov = $('edOver');
  const ctx = cv.getContext('2d'), octx = ov.getContext('2d');
  let dur = 0, pps = 60, segs = [], doubts = [], cur = 0, lastLeft = -1, raf = 0, drawQ = 0, stopAt = null;
  let drag = null, temp = null, col = null, wave = null, askRec = undefined, settle = 0;
  const pool = [];
  const shown = () => temp || segs;
  const segAt = (t, S = shown()) => {
    let lo = 0, hi = S.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (S[m].e <= t) lo = m + 1; else if (S[m].s > t) hi = m - 1; else return m;
    }
    return -1;
  };
  /** The part under t, which the keep / cut button changes: from the nearest edge of what stays,
   *  or split the user made, on each side. */
  const partAt = t => {
    let a = 0, b = dur;
    for (const x of [...shown().flatMap(g => [g.s, g.e]), ...api.splits()]) {
      if (x <= t + 1e-6 && x > a) a = x;
      if (x > t + 1e-6 && x < b) b = x;
    }
    return { s: a, e: b, kept: segAt(t) >= 0 };
  };
  const colors = () => {
    const g = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
    return { ink: g('--c-forest_ink'), mut: g('--c-forest_muted'), moss: g('--c-moss'), emer: g('--c-emerald'), mint: g('--c-mint'), line: g('--c-sage_line'), red: g('--c-brick_red') };
  };
  /** Waveform scale: the energy curve's floor and top on this video. */
  const scale = db => {
    const s = Array.from(db.filter((x, i) => i % 7 === 0)).sort((a, b) => a - b);
    const lo = s[Math.floor(s.length * 0.05)] ?? -60, hi = s[Math.floor(s.length * 0.995)] ?? -10;
    return { lo, hi: Math.max(hi, lo + 6) };
  };
  const view = () => {
    const vw = track.clientWidth || 360, t0 = (track.scrollLeft - vw / 2) / pps;
    return { vw, t0, t1: t0 + vw / pps };
  };
  const setLeft = x => { track.scrollLeft = x; lastLeft = track.scrollLeft; };
  const queueDraw = () => { if (!drawQ) drawQ = requestAnimationFrame(() => { drawQ = 0; draw(); placeHandles(); drawOver(); }); };

  // ---------------------------------------------------------------- layout and drawing

  function layout() {
    const vw = track.clientWidth;
    if (!vw || !dur) return;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    inner.style.width = `${Math.ceil(dur * pps + vw)}px`;
    cv.width = Math.round(vw * dpr); cv.height = Math.round(TH * dpr);
    cv.style.width = `${vw}px`; cv.style.height = `${TH}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const ow = ov.clientWidth || vw;
    ov.width = Math.round(ow * dpr); ov.height = Math.round(30 * dpr);
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    setLeft(cur * pps);
    queueDraw();
  }

  function draw() {
    if (!dur || !track.clientWidth) return;
    col ||= colors();
    const { vw, t0, t1 } = view();
    const X = t => (t - t0) * pps;
    const S = shown(), P = api.pieces(), keep = api.keep();
    ctx.clearRect(0, 0, vw, TH);
    const xa = Math.max(0, X(0)), xb = Math.min(vw, X(dur));
    if (xb <= xa) return;

    // ruler: a label every 70 px or more, small ticks between
    const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800].find(x => x * pps >= 70) || 3600;
    const minor = step / 5;
    ctx.fillStyle = col.mut;
    ctx.font = '500 10px "Inter Tight", system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    if (minor * pps >= 7) for (let t = Math.max(0, Math.ceil(t0 / minor) * minor); t <= Math.min(dur, t1); t += minor) ctx.fillRect(Math.round(X(t)), 13, 1, 3);
    for (let t = Math.max(0, Math.floor(t0 / step) * step); t <= Math.min(dur, t1 + step); t += step) {
      const x = Math.round(X(t));
      ctx.fillRect(x, 9, 1, 7);
      ctx.fillText(mmss(t, step < 1), x + 4, 6);
    }

    // the whole video, darker: what the cut leaves out
    const [m0, m1] = LANE.main;
    rr(ctx, xa, m0, xb - xa, m1 - m0, 8);
    ctx.fillStyle = 'rgba(15, 36, 29, .07)';
    ctx.fill();
    // what stays: green bars
    for (const g of S) {
      if (g.e < t0 || g.s > t1) continue;
      const x0 = X(g.s), x1 = X(g.e);
      rr(ctx, x0, m0, Math.max(2, x1 - x0), m1 - m0, 7);
      ctx.fillStyle = col.mint;
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = col.moss;
      ctx.stroke();
    }
    // the part the keep / cut button changes, outlined; the user's splits, as lines
    if (api.editable()) {
      const pt = partAt(cur);
      const x0 = Math.max(xa - 2, X(pt.s)), x1 = Math.min(xb + 2, X(pt.e));
      if (x1 - x0 > 2) {
        rr(ctx, x0 + 1, m0 + 1, x1 - x0 - 2, m1 - m0 - 2, 7);
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = col.ink;
        ctx.stroke();
      }
      ctx.fillStyle = col.ink;
      for (const x of api.splits()) {
        if (x < t0 || x > t1) continue;
        const sx = Math.round(X(x));
        ctx.fillRect(sx - 1, m0 - 3, 2, m1 - m0 + 6);
        ctx.beginPath(); ctx.moveTo(sx - 5, m0 - 4); ctx.lineTo(sx + 5, m0 - 4); ctx.lineTo(sx, m0 + 2); ctx.closePath(); ctx.fill();
      }
    }
    // the waveform, one bar per pixel, dark green where it stays
    const db = api.db();
    if (db) {
      wave ||= scale(db);
      const mid = (m0 + m1) / 2, half = (m1 - m0) / 2 - 6;
      let k = 0;
      for (let px = Math.floor(xa); px < xb; px++) {
        const ta = t0 + px / pps, tb = ta + 1 / pps;
        const f0 = Math.floor(ta * 100), f1 = Math.min(db.length, Math.max(f0 + 1, Math.ceil(tb * 100)));
        let mx = -Infinity;
        for (let f = Math.max(0, f0); f < f1; f++) if (db[f] > mx) mx = db[f];
        if (mx === -Infinity) continue;
        const h = Math.max(0.75, clamp((mx - wave.lo) / (wave.hi - wave.lo), 0, 1) * half);
        const tm = (ta + tb) / 2;
        while (k < S.length && S[k].e <= tm) k++;
        ctx.fillStyle = k < S.length && S[k].s <= tm ? col.moss : 'rgba(85, 100, 93, .42)';
        ctx.fillRect(px, mid - h, 1, h * 2);
      }
    }

    // the language of each piece
    const [s0, s1] = LANE.strip;
    ctx.font = '600 9px "Inter Tight", system-ui, sans-serif';
    for (let i = 0; i < P.length; i++) {
      const p = P[i];
      if (p.e < t0 || p.s > t1) continue;
      const L = api.pieceLang(i);
      if (!L) continue;
      const x0 = X(p.s), x1 = X(p.e);
      rr(ctx, x0, s0, Math.max(2, x1 - x0 - 1), s1 - s0, 3);
      ctx.fillStyle = L.kept ? col.emer : col.line;
      ctx.fill();
      if (x1 - x0 > 24) { ctx.fillStyle = L.kept ? '#fff' : col.mut; ctx.fillText(L.code.toUpperCase(), x0 + 4, (s0 + s1) / 2 + 0.5); }
    }
    // Whisper's open doubts: red, on the strip and around the stretch
    for (const d of doubts) {
      if (!d.open || d.e < t0 || d.s > t1) continue;
      const x0 = X(d.s), x1 = Math.max(X(d.s) + 4, X(d.e));
      rr(ctx, x0, s0, x1 - x0, s1 - s0, 3);
      ctx.fillStyle = col.red;
      ctx.fill();
      // the one the card asks about: a solid line; the others dashed
      const asked = askRec && askRec.rec === d.rec;
      ctx.setLineDash(asked ? [] : [4, 3]);
      ctx.lineWidth = asked ? 2.5 : 1.5;
      ctx.strokeStyle = col.red;
      rr(ctx, x0, m0 + 1, x1 - x0, m1 - m0 - 2, 6);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // the words, once there is room for them
    if (pps >= 38) {
      const W = api.words();
      const [w0, w1] = LANE.words;
      ctx.font = '500 11px "Inter Tight", system-ui, sans-serif';
      let lo = 0, hi = W.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (W[m] && W[m].e < t0) lo = m + 1; else hi = m; }
      let lastX = -1e9;
      for (let i = lo; i < W.length; i++) {
        const w = W[i];
        if (!w) continue;
        if (w.s > t1) break;
        const x = X(w.s);
        if (x < lastX + 5) continue;
        ctx.fillStyle = segAt((w.s + w.e) / 2, S) >= 0 ? col.ink : col.mut;
        ctx.fillText(w.w, x, (w0 + w1) / 2);
        lastX = x + ctx.measureText(w.w).width;
      }
    }
  }

  /** The strip above: the whole video, what stays, the doubts, the part in view and the playhead. */
  function drawOver() {
    const w = ov.clientWidth;
    if (!w || !dur) return;
    col ||= colors();
    const X = t => (t / dur) * w;
    octx.clearRect(0, 0, w, 30);
    octx.save();
    rr(octx, 0, 8, w, 14, 7);
    octx.fillStyle = 'rgba(15, 36, 29, .09)';
    octx.fill();
    octx.clip();
    octx.fillStyle = col.moss;
    for (const g of shown()) octx.fillRect(X(g.s), 8, Math.max(1, X(g.e) - X(g.s)), 14);
    octx.restore();
    octx.fillStyle = col.red;
    for (const d of doubts) if (d.open) octx.fillRect(X(d.s) - 1, 3, 2.5, 24);
    const { t0, t1 } = view();
    const a = clamp(X(t0), 0, w), b = clamp(X(t1), 0, w);
    rr(octx, a, 5, Math.max(4, b - a), 20, 5);
    octx.lineWidth = 1.5;
    octx.strokeStyle = col.ink;
    octx.stroke();
    octx.fillStyle = col.ink;
    octx.fillRect(Math.round(X(cur)) - 1, 1, 2, 28);
  }

  // ---------------------------------------------------------------- the edge handles

  function placeHandles() {
    const { vw } = view();
    const lo = (track.scrollLeft - vw) / pps, hi = (track.scrollLeft + vw) / pps;
    const S = shown();
    let n = 0;
    if (api.editable()) {
      for (let k = 0; k < S.length; k++) {
        if (S[k].e < lo) continue;
        if (S[k].s > hi) break;
        for (const side of ['s', 'e']) {
          const t = S[k][side];
          if (t < lo || t > hi) continue;
          const h = pool[n] || mkHandle();
          n++;
          h.dataset.k = k;
          h.dataset.side = side;
          h.style.left = `${vw / 2 + t * pps}px`;
          h.setAttribute('aria-label', api.t(side === 's' ? 'edgeStart' : 'edgeEnd') + ' ' + mmss(t));
          h.classList.toggle('active', !!drag && drag.k === k && drag.side === side);
          h.hidden = false;
        }
      }
    }
    for (let i = n; i < pool.length; i++) pool[i].hidden = true;
  }

  function mkHandle() {
    const h = el('div', { class: 'ed-h', role: 'slider', tabindex: '0' });
    h.addEventListener('pointerdown', grab);
    h.addEventListener('keydown', nudge);
    inner.append(h);
    pool.push(h);
    return h;
  }

  function grab(e) {
    const h = e.currentTarget, k = +h.dataset.k, side = h.dataset.side, g = segs[k];
    if (!g) return;
    e.preventDefault();
    e.stopPropagation();
    h.setPointerCapture(e.pointerId);
    v.pause();
    stopAt = null;
    drag = { k, side, h, orig: { ...g }, t: g[side], x: e.clientX, moved: false, auto: 0 };
    h.classList.add('active');
    h.onpointermove = ev => { drag.last = ev; if (Math.abs(ev.clientX - drag.x) > 3) drag.moved = true; follow(ev); };
    h.onpointerup = () => release(false);
    h.onpointercancel = () => release(true);
  }

  /** The edge under the finger; near either side of the track the track scrolls along. */
  function follow(e) {
    const r = track.getBoundingClientRect(), { t0 } = view(), { orig, side, k } = drag;
    const lo = side === 'e' ? orig.s + 0.15 : 0, hi = side === 'e' ? dur : orig.e - 0.15;
    drag.t = clamp(t0 + (e.clientX - r.left) / pps, lo, hi);
    temp = segs.map((g, i) => (i === k ? { ...g, [side]: drag.t } : g));
    drag.h.style.left = `${track.clientWidth / 2 + drag.t * pps}px`;
    seekTo(drag.t, true);
    showTime(drag.t);
    queueDraw();
    const edge = e.clientX - r.left < 28 ? -1 : r.right - e.clientX < 28 ? 1 : 0;
    if (edge && !drag.auto) {
      const roll = () => {
        if (!drag || !drag.last) return;
        const rr2 = track.getBoundingClientRect(), x = drag.last.clientX;
        // gently at the edge, faster the further out the finger goes
        const into = x - rr2.left < 28 ? x - rr2.left - 28 : rr2.right - x < 28 ? 28 - (rr2.right - x) : 0;
        if (!into) { drag.auto = 0; return; }
        setLeft(track.scrollLeft + Math.sign(into) * Math.min(10, 1 + Math.abs(into) / 6));
        follow(drag.last);
        drag.auto = requestAnimationFrame(roll);
      };
      drag.auto = requestAnimationFrame(roll);
    }
  }

  function release(cancelled) {
    const d = drag;
    if (!d) return;
    drag = null;
    temp = null;
    cancelAnimationFrame(d.auto);
    d.h.classList.remove('active');
    d.h.onpointermove = d.h.onpointerup = d.h.onpointercancel = null;
    if (cancelled) { queueDraw(); return; }
    commit(d.side, d.orig, d.t);
    // hear the cut: a moment on each side of it
    const t = d.t;
    listen(d.side === 'e' ? t - 1.6 : t - 1.1, d.side === 'e' ? t + 1.1 : t + 1.6);
  }

  /** The edit for moving one edge: the whole stretch kept up to the new edge, or the part cut. */
  function commit(side, orig, t) {
    let op = null;
    if (side === 'e') {
      if (t > orig.e + 0.01) op = { keep: true, s: orig.s, e: t };
      else if (t < orig.e - 0.01) op = { keep: false, s: t, e: orig.e };
    } else if (t < orig.s - 0.01) op = { keep: true, s: t, e: orig.e };
    else if (t > orig.s + 0.01) op = { keep: false, s: orig.s, e: t };
    if (op) api.edit(op);
    else queueDraw();
  }

  /** Arrow keys move a focused edge by a tenth of a second (half a second with Shift). */
  function nudge(e) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const h = e.currentTarget, g = segs[+h.dataset.k], side = h.dataset.side;
    if (!g) return;
    const d = (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 0.5 : 0.1);
    const t = side === 'e' ? clamp(g.e + d, g.s + 0.15, dur) : clamp(g.s + d, 0, g.e - 0.15);
    commit(side, g, t);
    userSeek(side === 'e' ? t - 0.6 : t);
  }

  // ---------------------------------------------------------------- the video and the playhead

  let seeking = false, want = null;
  /** Seeks without piling up: while one seek runs, only the latest wish waits. `fast` is for
   *  scrubbing (Safari's fastSeek goes to the nearest key frame); a precise seek follows. */
  function seekTo(t, fast) {
    want = t;
    // no frame yet: the seek waits for one (see 'loadeddata' below)
    if (seeking || v.readyState < 2) return;
    seeking = true;
    const w = want;
    want = null;
    const done = () => {
      v.removeEventListener('seeked', done);
      clearTimeout(guard);
      seeking = false;
      if (want != null) seekTo(want, fast);
    };
    const guard = setTimeout(done, 500);
    v.addEventListener('seeked', done);
    moveTo(v, w, fast);
    if (fast) { clearTimeout(settle); settle = setTimeout(() => { if (v.paused && !drag) seekTo(cur, false); }, 180); }
  }

  function userSeek(t) {
    if (!v.paused) v.pause();
    stopAt = null;
    cur = clamp(t, 0, dur);
    setLeft(cur * pps);
    seekTo(cur, true);
    frameUI(cur);
    queueDraw();
  }

  /** Plays a to b, then stops: to hear a cut. */
  function listen(a, b) {
    cur = clamp(a, 0, dur);
    stopAt = Math.min(dur, b);
    setLeft(cur * pps);
    want = null;
    // the time, the tag and the question there now, not only once the video plays (it may not)
    frameUI(cur);
    queueDraw();
    playFrom(v, cur);
  }

  function tick() {
    raf = 0;
    // a video that could not be decoded has no time to follow: the playhead stays where it was put
    if (v.paused || v.error) return;
    const t = playPos(v, vclock);
    if (stopAt != null && t >= stopAt) { v.pause(); stopAt = null; }
    cur = t;
    setLeft(t * pps);
    frameUI(t);
    queueDraw();
    raf = requestAnimationFrame(tick);
  }

  const showTime = t => { $('edTime').replaceChildren(mmss(t), el('span', { class: 'tot' }, ` / ${mmss(dur)}`)); };

  /** Everything that follows the playhead: the time, the darkening, the tag, the buttons, the question. */
  function frameUI(t) {
    showTime(t);
    const on = api.editable(), k = segAt(t);
    v.classList.toggle('out', on && k < 0);
    const tag = $('edTag');
    tag.textContent = on ? api.t(k >= 0 ? 'keptTag' : 'cutTag') : '';
    tag.classList.toggle('out', k < 0);
    const tg = $('edToggle');
    tg.textContent = api.t(k >= 0 ? 'removeHere' : 'addHere');
    tg.disabled = !on;
    $('edSplit').disabled = !on;
    // the outlined part follows the playhead
    if (on) queueDraw();
    // the question under the playhead; else the next one, from a moment before it (jumps to a
    // question start a second early), else the one just behind
    const O = doubts.filter(x => x.open);
    const d = O.find(x => t >= x.s && t <= x.e) || O.find(x => t >= x.s - 1.2 && t < x.s) || O.find(x => t > x.e && t <= x.e + 0.6) || null;
    // (undefined: the card is out of date, after any change; null: no question here)
    if (askRec === undefined || d?.rec !== askRec?.rec || d?.open !== askRec?.open) { ask(d); queueDraw(); }
  }

  /** Whisper's question for the stretch under the playhead. */
  function ask(d) {
    askRec = d;
    const box = $('edAsk');
    if (!d) { box.hidden = true; return; }
    // which part: its time and its words, so that one question is not taken for the one before
    const W = api.words().filter(w => w && (w.s + w.e) / 2 >= d.s && (w.s + w.e) / 2 <= d.e).map(w => w.w.trim()).filter(Boolean);
    const said = W.length > 8 ? [...W.slice(0, 7), '…'].join(' ') : W.join(' ');
    box.replaceChildren(
      el('p', {}, api.t('askLang', { lang: api.t('lang.' + api.keep()) })),
      el('p', { class: 'said' }, el('b', {}, mmss(d.s)), said ? ` “${said}”` : ''),
      el('div', { class: 'row' },
        el('button', { class: 'btn sm primary', type: 'button', onclick: () => api.answer(d.rec, true) }, api.t('keep')),
        el('button', { class: 'btn sm', type: 'button', onclick: () => api.answer(d.rec, false) }, api.t('cut')),
        el('button', { class: 'btn sm ghost', type: 'button', onclick: () => listen(d.s - 1, d.e + 1) }, '↺ ' + api.t('listen'))));
    box.hidden = false;
  }

  /** Keeps the part under the playhead (outlined on the timeline), or cuts it. */
  function toggleHere() {
    const p = partAt(cur);
    if (p.e - p.s > 0.05) api.edit({ keep: !p.kept, s: p.s, e: p.e });
  }
  /** Splits the part under the playhead in two there, so that each side can be kept or cut. */
  function splitHere() {
    const p = partAt(cur);
    if (cur - p.s < 0.1 || p.e - cur < 0.1) return; // on an edge already
    api.edit({ split: Math.round(cur * 100) / 100 });
  }

  /** To 1.2 s before the next (or previous) edge of a stretch, and play past it. */
  function jumpCut(dir) {
    const edges = segs.flatMap(g => [g.s, g.e]).sort((a, b) => a - b);
    const b = dir > 0 ? edges.find(x => x - 1.2 > cur + 0.05) : edges.filter(x => x - 1.2 < cur - 0.3).at(-1);
    if (b == null) return;
    listen(b - 1.2, b + 1.5);
  }

  function setZoom(p) {
    const fit = (track.clientWidth * 0.92) / Math.max(1, dur);
    pps = clamp(p, Math.min(fit, 60), MAX_PPS);
    inner.style.width = `${Math.ceil(dur * pps + track.clientWidth)}px`;
    setLeft(cur * pps);
    queueDraw();
  }

  // ---------------------------------------------------------------- input

  track.addEventListener('scroll', () => {
    if (!drag && Math.abs(track.scrollLeft - lastLeft) > 1) {
      // the user moved the timeline: it scrubs
      lastLeft = track.scrollLeft;
      if (!v.paused) v.pause();
      stopAt = null;
      cur = clamp(track.scrollLeft / pps, 0, dur);
      seekTo(cur, true);
      frameUI(cur);
    }
    queueDraw();
  }, { passive: true });

  // a tap puts that moment under the playhead; with a mouse, dragging the track scrubs
  let tap = null;
  track.addEventListener('pointerdown', e => {
    if (e.target.closest('.ed-h')) return;
    tap = { x: e.clientX, left: track.scrollLeft, id: e.pointerId, mouse: e.pointerType === 'mouse', moved: false };
    if (tap.mouse) { track.setPointerCapture(e.pointerId); e.preventDefault(); }
  });
  track.addEventListener('pointermove', e => {
    if (!tap || tap.id !== e.pointerId) return;
    if (Math.abs(e.clientX - tap.x) > 5) tap.moved = true;
    if (tap.mouse && tap.moved) track.scrollLeft = tap.left - (e.clientX - tap.x);
  });
  track.addEventListener('pointerup', e => {
    if (tap && !tap.moved) {
      const r = track.getBoundingClientRect(), { t0 } = view();
      const tt = t0 + (e.clientX - r.left) / pps, y = e.clientY - cv.getBoundingClientRect().top;
      // a tap on a piece's language (the strip under the waveform) switches it: kept or cut
      const P = api.editable() && y >= LANE.strip[0] - 9 && y <= LANE.strip[1] + 9 ? api.pieces() : [];
      const i = P.findIndex(p => p.s - 0.05 <= tt && tt <= p.e + 0.05);
      if (i >= 0) { api.flip(i); userSeek(Math.max(0, P[i].s)); } else userSeek(tt);
    }
    tap = null;
  });
  track.addEventListener('pointercancel', () => { tap = null; });

  // two fingers zoom, and so does Ctrl (or ⌘) with the wheel
  let pinch = null;
  const spread = ts => Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY) || 1;
  track.addEventListener('touchstart', e => { if (e.touches.length === 2) pinch = { d: spread(e.touches), p: pps }; }, { passive: true });
  track.addEventListener('touchmove', e => {
    if (pinch && e.touches.length === 2) { e.preventDefault(); setZoom(pinch.p * spread(e.touches) / pinch.d); }
  }, { passive: false });
  track.addEventListener('touchend', e => { if (e.touches.length < 2) pinch = null; });
  track.addEventListener('wheel', e => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    setZoom(pps * Math.exp(-e.deltaY / 240));
  }, { passive: false });

  // the strip above: tap or drag to go anywhere in the video
  ov.addEventListener('pointerdown', e => {
    ov.setPointerCapture(e.pointerId);
    const at = ev => { const r = ov.getBoundingClientRect(); userSeek(clamp((ev.clientX - r.left) / r.width, 0, 1) * dur); };
    at(e);
    ov.onpointermove = at;
    ov.onpointerup = ov.onpointercancel = () => { ov.onpointermove = null; };
  });

  $('edPlay').addEventListener('click', () => {
    if (!v.paused) { v.pause(); return; }
    if (cur >= dur - 0.05) cur = 0;
    stopAt = null;
    want = null;
    playFrom(v, cur);
  });
  $('edPrev').addEventListener('click', () => jumpCut(-1));
  $('edNext').addEventListener('click', () => jumpCut(1));
  $('edIn').addEventListener('click', () => setZoom(pps * 1.6));
  $('edOut').addEventListener('click', () => setZoom(pps / 1.6));
  $('edToggle').addEventListener('click', toggleHere);
  $('edSplit').addEventListener('click', splitHere);
  $('edUndo').addEventListener('click', () => api.undo());

  const playBtn = () => {
    const b = $('edPlay');
    b.classList.toggle('playing', !v.paused);
    b.setAttribute('aria-label', api.t(v.paused ? 'play' : 'pause'));
  };
  const vclock = frameClock(v);
  const keepUp = () => { if (!v.paused && !raf) raf = requestAnimationFrame(tick); };
  v.addEventListener('play', () => { preview.pause(); playBtn(); keepUp(); });
  // if the loop above ever stops while the video plays, these start it again
  v.addEventListener('playing', keepUp);
  v.addEventListener('timeupdate', keepUp);
  v.addEventListener('pause', () => { playBtn(); frameUI(cur); });
  v.addEventListener('loadedmetadata', () => { if (!dur) { dur = v.duration; layout(); } });
  // the first frame is in: a seek that waited for it goes now
  v.addEventListener('loadeddata', () => { if (v.paused && (want ?? cur) > 0.05) seekTo(want ?? cur, false); });
  new ResizeObserver(() => layout()).observe(track);

  // ---------------------------------------------------------------- the preview of the cut

  // ---------------------------------------------------------------- the preview of the cut

  // Two video elements take turns. While one plays a stretch, the other waits, paused, at the start
  // of the next one, so a join is a switch from one to the other (about a frame) instead of a seek,
  // which decodes from the key frame before and stood the picture and the sound still for half a
  // second at every join. The sound goes through Web Audio where that is safe, for the same 12 ms
  // fades at each join as the video that is made, and the same voice equaliser (VOICE in ffmpeg.js,
  // without its gate). On an iPhone only with the Audio Session API (iOS 16.4+), which lets Web Audio
  // play with the ringer off; elsewhere the joins are switched with `muted`.
  const preview = (() => {
    const A0 = $('cutVideo'), btn = $('cutPlay'), bar = $('cutSeek');
    const B0 = A0.cloneNode();
    B0.id = 'cutVideo2';
    B0.setAttribute('aria-hidden', 'true');
    A0.after(B0);
    A0.classList.add('on');
    const els = [A0, B0], clock = new Map(els.map(e => [e, frameClock(e)]));
    let act = A0, idle = B0; // the one on screen, and the one that waits at the next stretch
    let P = [], total = 0, k = 0, T = 0, praf = 0, primed = false, on = false;
    // The waiting video is sent a moment before its stretch (PRE, in the part that is cut, not heard
    // nor seen) and started `lead` before the stretch on screen ends, so that it reaches its stretch
    // as the other one ends its own. `lead` learns from each join how early or late that was.
    const PRE = 0.1;
    let ready = null; // {i, s, from}: the stretch `idle` waits for, and where it was sent
    let sw = null; // a switch under way: {el, at, end}
    let lead = PRE + 0.06;
    const at = x => {
      for (let i = 0; i < P.length; i++) if (x < P[i].t0 + (P[i].e - P[i].s) - 1e-3) return { i, t: P[i].s + Math.max(0, x - P[i].t0) };
      return { i: Math.max(0, P.length - 1), t: P.at(-1)?.e ?? 0 };
    };
    const labels = () => {
      $('cutTime').textContent = mmss(T);
      $('cutTotal').textContent = mmss(total);
      bar.value = total ? Math.round((T / total) * 1000) : 0;
      btn.classList.toggle('playing', on);
      btn.setAttribute('aria-label', api.t(on ? 'pause' : 'play'));
      btn.disabled = bar.disabled = !P.length;
    };

    // the sound: a gain for each video, then the voice equaliser
    const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    let ac = null, chain = null;
    const gains = new Map();
    /** Starts Web Audio, from the tap on play (a browser lets it start only from a tap). */
    function sound() {
      if (ac === false) return;
      try {
        if (!ac) {
          const AC = window.AudioContext || window.webkitAudioContext;
          if (!AC || (IOS && !navigator.audioSession)) { ac = false; return; }
          if (navigator.audioSession) navigator.audioSession.type = 'playback';
          ac = new AC();
          const f = (type, freq, q, g) => { const n = ac.createBiquadFilter(); n.type = type; n.frequency.value = freq; if (q != null) n.Q.value = q; if (g != null) n.gain.value = g; return n; };
          const eq = [f('highpass', 90, -3.01), f('peaking', 250, 1.2, -3), f('peaking', 3200, 1.0, 3), f('highshelf', 8000, null, 1.5)];
          eq.reduce((x, y) => (x.connect(y), y)).connect(ac.destination);
          chain = eq[0];
          window.__pvAudio = () => ({ ac, end: eq.at(-1) }); // for tests: what the preview sounds like
          ac.addEventListener('statechange', route);
        }
        if (ac.state !== 'running') ac.resume().then(route, () => {});
        route();
      } catch (e) { ac = false; }
    }
    /** Each video goes through its gain, once the audio is running (not before: a video routed into
     *  an audio graph that does not run is not heard at all). */
    function route() {
      if (!ac || ac.state !== 'running') return;
      for (const el of els) {
        if (gains.has(el)) continue;
        try {
          const g = ac.createGain();
          g.gain.value = el._lv ?? 0;
          ac.createMediaElementSource(el).connect(g).connect(chain);
          gains.set(el, g);
        } catch (e) { return; }
      }
    }
    /** Heard (1) or not (0): a 12 ms fade through Web Audio, else `muted`. */
    function level(el, x, d = 0.012) {
      if (el._lv === x) return;
      el._lv = x;
      const g = gains.get(el);
      if (g && ac.state === 'running') {
        const n = ac.currentTime;
        g.gain.cancelScheduledValues(n);
        g.gain.setValueAtTime(g.gain.value, n);
        g.gain.linearRampToValueAtTime(x, n + d);
        if (el.muted && el._to == null) el.muted = false; // (playFrom keeps it muted until it is in place)
      } else el.muted = x === 0;
    }

    // the first frame of the cut, once the video has frames (a seek before that can get stuck)
    const prime = () => { if (!primed && P.length && !on && act.readyState >= 2) { primed = true; if (P[0].s > 0.05) moveTo(act, P[0].s); } };
    /** A video that has never played has no frame on an iPhone, and cannot be sent anywhere: a
     *  silent play and pause gives it one. From the tap on play. */
    function warm(el) {
      if (el.readyState >= 2 || el._warm) return;
      el._warm = true;
      el.muted = true;
      el.play().then(() => { if (el !== act || !on) el.pause(); el.muted = el._lv === 0 && !gains.has(el); }, () => { el._warm = false; });
    }
    /** Sends the waiting video to the start of the next stretch. */
    function prep() {
      const i = k + 1;
      if (sw || i >= P.length) return;
      if (ready && ready.i === i && Math.abs(ready.s - P[i].s) < 0.01) return;
      if (idle.readyState < 2 || !idle.paused) return; // again on a later frame
      const from = Math.max(0, P[i].s - PRE);
      moveTo(idle, from);
      ready = { i, s: P[i].s, from };
    }
    const waiting = () => ready && ready.i === k + 1 && !idle.seeking && idle.readyState >= 3 && Math.abs(idle.currentTime - ready.from) < 0.15;
    /** The waiting video has reached its stretch: it takes over. */
    function swap(el) {
      if (!sw || sw.el !== el) return;
      // early (the stretch on screen had some left) or late (it had ended): next time, start later or sooner
      const g = P[k], tA = playPos(act, clock.get(act));
      const off = sw.end != null ? (performance.now() - sw.end) / 1000 : -Math.max(0, g.e - tA);
      lead = clamp(lead + off * 0.6, PRE, PRE + 0.5);
      const old = act;
      act = el; idle = old; k++; sw = null; ready = null;
      act.classList.add('on'); old.classList.remove('on');
      level(act, 1);
      level(old, 0);
      old.pause();
    }
    const arrived = (el, t) => sw && sw.el === el && !el.paused && t >= ready.s - 0.012;
    function set(S) {
      // stretches less than a few frames apart play as one
      P = [];
      for (const g of S) { const last = P.at(-1); if (last && g.s - last.e < 0.08) last.e = g.e; else P.push({ s: g.s, e: g.e }); }
      let acc = 0;
      for (const g of P) { g.t0 = acc; acc += g.e - g.s; }
      total = acc;
      // the next stretch may have changed: the waiting video is sent again
      if (sw) { sw.el.pause(); level(sw.el, 0, 0); sw = null; }
      ready = null;
      if (on) {
        // carry on from the same moment, or from the next stretch if it was just cut
        const t = playPos(act, clock.get(act)), i = P.findIndex(g => g.e > t + 0.01);
        if (i < 0) stop(total); else { k = i; if (t < P[i].s) moveTo(act, P[i].s); }
      } else { T = Math.min(T, total); prime(); }
      $('outPrev').classList.toggle('empty', !P.length);
      labels();
    }
    function stop(t) {
      on = false;
      if (sw) sw = null;
      for (const el of els) { el.pause(); level(el, el === act ? 1 : 0, 0); }
      if (t != null) T = t;
      labels();
    }
    function ptick() {
      praf = 0;
      if (!on || act.error) return;
      const next = () => { labels(); praf = requestAnimationFrame(ptick); };
      // a switch under way: the waiting video has been started, and takes over at its first frame
      if (sw) {
        if (arrived(idle, idle.currentTime)) swap(idle);
        else if (performance.now() - sw.at > 900 + PRE * 1000) { idle.pause(); level(idle, 0, 0); sw = null; ready = null; } // it did not start: a jump instead
        if (sw) {
          // the stretch on screen ends before the other video is there: nothing past it is heard, and
          // its last frame stays
          const g = P[k], t = playPos(act, clock.get(act));
          if (g && t > g.e - 0.006) { level(act, 0); sw.end ??= performance.now(); }
          if (g && t > g.e + 0.02 && !act.paused) act.pause();
          return next();
        }
      }
      // a jump that is still landing: the time stays where it was sent, and nothing is heard
      if (act.seeking && performance.now() - (act._seekAt ?? -1e9) < 1000) { level(act, 0); return next(); }
      // started, not moved into its stretch yet (muted by playFrom until it is)
      if (act._to != null) return next();
      if (act.paused) return next();
      const t = playPos(act, clock.get(act));
      let g = P[k];
      if (!g || t >= g.e + 0.25 || t < g.s - 0.3) {
        // out of its stretch (a seek from the bar, a change to the cut): on to the stretch it is in,
        // else over the cut to the next one
        const j = P.findIndex(x => x.e - 0.03 > t);
        if (j < 0) { stop(total); return; }
        k = j; g = P[j]; ready = null;
        if (t < g.s - 0.05) { moveTo(act, g.s); T = g.t0; level(act, 0); return next(); }
      }
      T = g.t0 + clamp(t - g.s, 0, g.e - g.s);
      const nx = P[k + 1];
      if (t >= g.e - lead) {
        if (!nx) { if (t >= g.e - 0.02) { level(act, 0); stop(total); return; } }
        else if (waiting()) {
          // the next stretch is ready in the other video: start it, it takes over at its first frame
          sw = { at: performance.now(), el: idle, end: null };
          level(idle, 0, 0);
          idle.play().catch(() => { sw = null; ready = null; });
          return next();
        } else if (t >= g.e - 0.02) {
          // not ready: this video jumps over the cut itself (the old way)
          k++; g = nx; ready = null;
          moveTo(act, g.s); T = g.t0; level(act, 0);
          return next();
        }
      }
      // only what stays is heard: fades out at the end of the stretch, in once a jump has landed
      level(act, t >= g.s - 0.08 && t <= g.e - 0.006 ? 1 : 0);
      prep();
      next();
    }
    btn.addEventListener('click', () => {
      if (!P.length) return;
      if (on) { stop(); return; }
      if (T >= total - 0.05) T = 0;
      const p = at(T);
      k = p.i; sw = null; ready = null;
      sound();
      on = true;
      level(act, 1, 0);
      level(idle, 0, 0);
      warm(idle);
      // muted until it is in the stretch, so no cut moment is heard first
      playFrom(act, p.t, true);
      labels();
      pfollow();
    });
    bar.addEventListener('input', () => {
      if (!P.length) return;
      T = (bar.value / 1000) * total;
      const p = at(T);
      k = p.i;
      if (sw) { sw.el.pause(); sw = null; }
      ready = null;
      if (act.readyState >= 2) moveTo(act, p.t);
      labels();
    });
    const pfollow = () => { if (on && !praf) praf = requestAnimationFrame(ptick); };
    for (const el of els) {
      clock.get(el).on = mt => { if (arrived(el, mt)) swap(el); };
      el.addEventListener('play', () => { if (el === act) v.pause(); pfollow(); });
      el.addEventListener('playing', pfollow);
      el.addEventListener('timeupdate', pfollow);
      // paused from outside (another app's sound, the lock screen): the preview stops
      el.addEventListener('pause', () => { if (el === act && on && !sw && el._to == null) stop(); });
      el.addEventListener('loadeddata', prime);
    }
    const each = f => { for (const el of els) f(el); };
    return {
      set, pause: () => { if (on) stop(); },
      load: url => { each(el => { el.src = firstFrame(url); el._warm = false; el._lv = undefined; }); primed = false; T = 0; P = []; total = 0; ready = null; sw = null; on = false; labels(); },
      // gives back the decoders, keeping the place: back() picks up where it was
      free: () => { stop(); each(el => { el.removeAttribute('src'); el.load(); el._warm = false; }); primed = false; T = 0; k = 0; ready = null; labels(); },
      back: url => { each(el => { if (!el.getAttribute('src')) el.src = firstFrame(url); }); },
    };
  })();

  // ---------------------------------------------------------------- what the page calls

  let url = null, freed = false;
  return {
    /** A new video. */
    load(u, duration) {
      url = u; freed = false;
      v.src = firstFrame(url);
      dur = duration || 0;
      cur = 0; segs = []; doubts = []; wave = null; askRec = undefined; stopAt = null;
      pps = 60;
      preview.load(url);
      layout();
      frameUI(0);
    },
    /** The cut, the doubts or the data changed. */
    update() {
      if (!wave && api.db()) queueDraw();
      segs = api.segments();
      doubts = api.doubts();
      preview.set(segs);
      $('edUndo').disabled = !api.canUndo();
      askRec = undefined;
      frameUI(cur);
      queueDraw();
    },
    /** The step became visible (sizes are known now) or the texts changed. */
    show() {
      if (freed && url) {
        freed = false;
        v.src = firstFrame(url);
        want = cur; // the place it was: 'loadeddata' goes back there
        preview.back(url);
      }
      col = null; layout(); frameUI(cur); playBtn();
    },
    pause() { v.pause(); preview.pause(); },
    /** Lets go of both players' decoders, for the export (on a phone it needs the memory). */
    free() {
      if (freed || !url) return;
      freed = true;
      v.pause(); v.removeAttribute('src'); v.load();
      preview.free();
    },
    /** Jumps to the next question Whisper has, and plays it. */
    nextDoubt() {
      const open = doubts.filter(d => d.open).sort((a, b) => a.s - b.s);
      const d = open.find(x => x.s > cur + 0.3) || open[0];
      if (!d) return;
      listen(d.s - 1, d.e + 1);
      // the card and the timeline above it, on screen (on a phone they are below the count)
      setTimeout(() => { const box = $('edAsk'); if (!box.hidden) box.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, 400);
    },
  };
}
