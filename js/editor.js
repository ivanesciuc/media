// The review step: the original video over a timeline of the whole video, and a preview of the cut
// below it.
//
// The timeline works like a phone video editor's. The playhead stays in the middle and the track
// moves under it: swipe the track (or drag it with the mouse) to scrub, press play and it follows.
// The stretches that stay in the video are green bars over the audio's waveform, and their edges can
// be dragged to make them longer or shorter; letting go of an edge plays the moment around it. The
// video darkens wherever the cut leaves it out. Under the bars, a strip with the label of each
// piece, who speaks in it or its language (a tap on one switches that piece between kept and cut),
// red where Whisper is unsure on the language path's word review (the
// question for it shows up when the playhead gets there), and the transcript's words when zoomed
// in. The part under the playhead is outlined: the keep / cut button changes all of it, and Split
// cuts it in two at the playhead first. A strip above shows the whole video at once.
//
// The timeline is drawn on canvases, so an hour-long sermon is as light as a minute; only the edge
// handles near the view are elements. The page gives the data through `api` (see app.js) and gets
// the user's edits back as {keep, s, e} stretches (applyEdits in analyze.js) and {split} points.
import { undoVoice } from './level.js';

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

/**
 * Calls `pause()` once a player is scrolled out of sight: less than a third of each of `boxes` left
 * between the bar at the top and the one at the bottom (it went on playing, unseen, under the other
 * video). The original's boxes are its picture and its timeline: it plays on while either is seen.
 */
export function pauseHidden(boxes, pause) {
  if (typeof IntersectionObserver === 'undefined') return;
  const seen = new Map(boxes.map(b => [b, true]));
  const io = new IntersectionObserver(es => {
    for (const e of es) seen.set(e.target, e.intersectionRatio >= 0.34);
    if (![...seen.values()].some(Boolean)) pause();
  }, { rootMargin: '-72px 0px -96px 0px', threshold: [0, 0.34] });
  for (const b of boxes) io.observe(b);
}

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

    // each piece's label: who speaks in it (its name, or its initial where the name doesn't fit),
    // or its language
    const [s0, s1] = LANE.strip;
    ctx.font = '600 9px "Inter Tight", system-ui, sans-serif';
    const fits = (txt, w) => !!txt && ctx.measureText(txt).width + 7 <= w;
    for (let i = 0; i < P.length; i++) {
      const p = P[i];
      if (p.e < t0 || p.s > t1) continue;
      const L = api.pieceLang(i);
      if (!L) continue;
      const x0 = X(p.s), x1 = X(p.e);
      rr(ctx, x0, s0, Math.max(2, x1 - x0 - 1), s1 - s0, 3);
      ctx.fillStyle = L.kept ? col.emer : col.line;
      ctx.fill();
      const txt = L.label == null ? (x1 - x0 > 24 ? L.code.toUpperCase() : '')
        : fits(L.label, x1 - x0) ? L.label : fits(L.short, x1 - x0) ? L.short : '';
      if (txt) { ctx.fillStyle = L.kept ? '#fff' : col.mut; ctx.fillText(txt, x0 + 4, (s0 + s1) / 2 + 0.5); }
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
  pauseHidden([v.parentElement, track], () => { if (!v.paused) v.pause(); });
  // if the loop above ever stops while the video plays, these start it again
  v.addEventListener('playing', keepUp);
  v.addEventListener('timeupdate', keepUp);
  v.addEventListener('pause', () => { playBtn(); frameUI(cur); });
  v.addEventListener('loadedmetadata', () => { if (!dur) { dur = v.duration; layout(); } });
  // the first frame is in: a seek that waited for it goes now
  v.addEventListener('loadeddata', () => { if (v.paused && (want ?? cur) > 0.05) seekTo(want ?? cur, false); });
  new ResizeObserver(() => layout()).observe(track);

  // ---------------------------------------------------------------- the preview of the cut

  // The preview plays the kept stretches one after the other, joined as the video that is made joins
  // them, and sounds as it will. Its sound leads: a 24 kHz copy of the audio with the voice cleaned
  // up as in the final file (ffmpeg makes it with Whisper's, see ffmpeg.js) played through Web Audio,
  // the same frame-aligned stretches as the file (api.cut), each starting on the very sample where
  // the one before ends, with the file's 12 ms fades at the joins; then the file's level, -14 LUFS,
  // measured on the cut as it is now (level.js), and a limiter so that nothing clips. With the
  // clean-up off, its tone is undone again (undoVoice). Nothing is reached by seeking, so nothing is
  // heard twice, stretched or late, whatever the phone. The picture follows the sound: two muted videos
  // take turns, the one off screen waiting, paused, at the start of the next stretch, so a join is a
  // switch (an iPhone takes up to half a second to seek). A picture that drifts is nudged back by its
  // speed, or by a seek when it is far off, and it never plays on into a part that is cut.
  // Where Web Audio can't be used (an iPhone before iOS 16.4, where it is silent with the ringer
  // off, or no copy of the audio), or its clock doesn't run, one video plays with its own sound (not
  // cleaned up nor levelled) and seeks at each join: it may stop for a moment there, but plays
  // nothing twice.
  const preview = (() => {
    const A0 = $('cutVideo'), btn = $('cutPlay'), bar = $('cutSeek');
    const B0 = A0.cloneNode();
    B0.id = 'cutVideo2';
    B0.setAttribute('aria-hidden', 'true');
    A0.after(B0);
    A0.classList.add('on');
    const els = [A0, B0], clock = new Map(els.map(e => [e, frameClock(e)]));
    let act = A0, idle = B0; // the one on screen, and the one that waits at the next stretch
    // P: the stretches, with their place in the preview (t0); Q: the same for the picture, which
    // plays through gaps of a frame or two instead of switching
    let P = [], Q = [], total = 0, T = 0, k = 0, on = false, mode = null, praf = 0;
    const JOIN = 0.07;
    const at = x => {
      for (let i = 0; i < P.length; i++) if (x < P[i].t0 + (P[i].e - P[i].s) - 1e-3) return { i, t: P[i].s + Math.max(0, x - P[i].t0) };
      return { i: Math.max(0, P.length - 1), t: P.at(-1)?.e ?? 0 };
    };
    /** Where source time x is in the preview, or the start of the next stretch after it. */
    const outOf = x => {
      const i = P.findIndex(g => g.e > x + 1e-3);
      return i < 0 ? null : P[i].t0 + Math.max(0, x - P[i].s);
    };
    const labels = () => {
      $('cutTime').textContent = mmss(T);
      $('cutTotal').textContent = mmss(total);
      bar.value = total ? Math.round((T / total) * 1000) : 0;
      btn.classList.toggle('playing', on);
      btn.setAttribute('aria-label', api.t(on ? 'pause' : 'play'));
      btn.disabled = bar.disabled = !P.length;
    };

    // ---- the sound

    const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const LOOK = 1, CH = 1, FADE = 0.012; // scheduled up to LOOK s ahead, in buffers of CH s; the file's fades
    const TARGET = -14, MOST = 10 ** (36 / 20); // the file's loudness (LUFS), and the most the level lifts
    // The limiter: a compressor, 20:1 above -4.5 dB with no knee. As the Web Audio spec has it, a
    // compressor lifts everything by a makeup gain, (1 / its gain at full scale)^0.6, here 2.6 dB:
    // the level is lowered as much before it, so that it holds at -1.9 dB as loudnorm at -2.
    const LIM = { threshold: -4.5, knee: 0, ratio: 20, attack: 0.002, release: 0.15 };
    const MAKEUP = 10 ** ((-0.6 * LIM.threshold * (1 - 1 / LIM.ratio)) / 20);
    // ac: the context (false: Web Audio is not used), out: the level, then (with the clean-up off)
    // its tone undone, then the limiter
    let ac = null, out = null, undo = null, lim = null, ses = null, began = 0, gain = null, rest = 0, froze = 0;
    let wd = { ct: -1, at: 0, kick: 0, T: -1, Tat: 0 };
    window.__pvAudio = () => ({ ac, end: lim, ses, P, mode: () => mode, gain: () => gain, undo: !!undo }); // for tests: what the preview sounds like
    /** Asks the context to run. Always, whatever it says: Safari can say 'running' for a context
     *  whose clock stands still (right after suspend(), as the samples on the second step found), and
     *  an iPhone's can be 'interrupted' (a call, Siri). */
    const wake = () => { try { ac?.resume().catch(() => {}); } catch (e) { /* closed */ } };
    /** Web Audio, started from the tap on play (a browser lets it start only from a tap). False where
     *  it can't be used. */
    function sound(pcm) {
      if (ac === false || !pcm?.data?.length || pcm.data.length / pcm.rate < P.at(-1).e - 0.5) return false;
      try {
        if (!ac) {
          const AC = window.AudioContext || window.webkitAudioContext;
          if (!AC || (IOS && !navigator.audioSession)) { ac = false; return false; }
          // plays with the ringer switch off, as a video does
          try { navigator.audioSession.type = 'playback'; } catch (e) { /* no Audio Session API */ }
          const me = ac = new AC();
          out = ac.createGain();
          lim = ac.createDynamicsCompressor();
          for (const k in LIM) lim[k].value = LIM[k];
          lim.connect(ac.destination);
          undo = null;
          route(true);
          gain = null;
          level(false);
          ac.addEventListener('statechange', () => {
            if (ac !== me || !on || mode !== 'wa' || !ses) return;
            if (me.state === 'running') arm(ses);
            // taken away (a call, Siri, another app): the preview stops
            else if (me.state === 'interrupted') stop();
            // its own suspend() after a pause, landing after a new play: on again
            else wake();
          });
        }
        clearTimeout(rest);
        wake();
        route();
        // a sound of nothing, started in the tap itself: some iPhones only then let the audio out
        const b = ac.createBufferSource();
        b.buffer = ac.createBuffer(1, 1, ac.sampleRate);
        b.connect(out);
        b.start();
        wd = { ct: ac.currentTime, at: performance.now(), kick: performance.now(), T: -1, Tat: performance.now() };
        return true;
      } catch (e) { ac = false; return false; }
    }
    /** The way out of the level: straight to the limiter, or (the clean-up off) through the voice
     *  chain's tone undone (its exact inverse; the 90 Hz high-pass and the gate stay). */
    function route(first) {
      if (!ac) return;
      const off = api.voice?.() === false && typeof ac.createIIRFilter === 'function';
      if (!first && off === !!undo) return;
      try { out.disconnect(); } catch (e) { /* not connected */ }
      if (undo) for (const f of undo) try { f.disconnect(); } catch (e) { /* gone */ }
      undo = off ? undoVoice(ac.sampleRate).map(([b0, b1, b2, a0, a1, a2]) => ac.createIIRFilter([b0, b1, b2], [a0, a1, a2])) : null;
      [out, ...(undo || []), lim].reduce((a, b) => { a.connect(b); return b; });
    }
    /** The level: the gain that brings the cut as it is now to the file's -14 LUFS (api.loudness:
     *  null while the copy is still being measured, when the last one stays). */
    function level(smooth) {
      const L = P.length ? api.loudness?.(P) : null;
      if (L != null && Number.isFinite(L)) gain = Math.min(MOST, 10 ** ((TARGET - L) / 20));
      if (!ac || !out) return;
      // (until it is measured: the copy's own level, which is 6 dB down)
      const v = (gain ?? 2) / MAKEUP;
      try {
        if (smooth) out.gain.setTargetAtTime(v, ac.currentTime, 0.05);
        else { out.gain.cancelScheduledValues(0); out.gain.value = v; }
      } catch (e) { /* closed */ }
    }
    /** While it plays: a clock that stands still is asked to run again, and after 1.5 s the video's
     *  own sound takes over (so a tap on play is always heard). False then. */
    function ticking() {
      const now = performance.now(), ct = ac.currentTime;
      if (ct !== wd.ct) { wd.ct = ct; wd.at = now; return true; }
      if (now - wd.at > 250 && now - wd.kick > 250) { wd.kick = now; wake(); window.__pvLog?.push({ kick: ct, state: ac.state }); }
      if (now - wd.at < 1500) return true;
      fallback();
      return false;
    }
    /** Web Audio given up for this play: the video's sound from where the preview is. The next tap
     *  makes a new context; after a second one stood still, the video's sound for good. */
    function fallback() {
      window.__pvLog?.push({ fallback: ac.state, T });
      quiet();
      const old = ac;
      ac = ++froze >= 2 ? false : null;
      out = undo = lim = null;
      try { old.close().catch(() => {}); } catch (e) { /* closed */ }
      mode = 'el';
      // (the one on screen goes on from where it is: a pause now would stop the preview)
      idle.pause();
      for (const el of els) { speed(el, 1); el._go = null; el._rate = null; }
      const p = at(T);
      k = p.i;
      act.muted = false;
      playFrom(act, p.t, true);
    }
    const frames = (g, R) => Math.max(1, Math.round((g.e - g.s) * R));
    /** How the 24 kHz copy is read between its samples: a 16-tap windowed sinc (Kaiser), flat to
     *  8 kHz (1.3 dB down at 10 kHz, where a cubic loses 3.3) and with the images above 12 kHz
     *  24 dB down or more (a cubic leaves them 8 dB down: a hiss on the s's the file hasn't got).
     *  PH phases, each summing to one. */
    const TAPS = 16, PH = 1024;
    const KERN = (() => {
      const i0 = v => { let sum = 1, t = 1; for (let k = 1; k < 32; k++) { t *= (v / (2 * k)) ** 2; sum += t; } return sum; };
      const fc = 0.47, beta = 6, half = TAPS / 2, k = new Float32Array(PH * TAPS);
      for (let p = 0; p < PH; p++) {
        let sum = 0;
        for (let j = 0; j < TAPS; j++) {
          const t = p / PH - (j - half + 1), v = 2 * fc * t;
          const w = (v === 0 ? 1 : Math.sin(Math.PI * v) / (Math.PI * v)) * (Math.abs(t) < half ? i0(beta * Math.sqrt(1 - (t / half) ** 2)) / i0(beta) : 0);
          k[p * TAPS + j] = w;
          sum += w;
        }
        for (let j = 0; j < TAPS; j++) k[p * TAPS + j] /= sum;
      }
      return k;
    })();
    /** Frames [f0, f1) of stretch g (M frames at the context's rate R), from the 24 kHz copy, with the
     *  fades at its two ends (or at its qa and qb, silent outside them). The copy is read between its
     *  samples through KERN: resampled here, each buffer starts on a frame of its own and the next one
     *  carries on. */
    function chunk(pcm, g, M, f0, f1, R) {
      const buf = ac.createBuffer(1, f1 - f0, R), x = buf.getChannelData(0), D = pcm.data, L = D.length - 1;
      const a = g.s * pcm.rate, step = ((g.e - g.s) * pcm.rate) / M, F = Math.max(1, Math.min(Math.round(FADE * R), M >> 2));
      // silent before qa and after qb, when those are set (the other voice's short sound at an edge)
      const at = q => Math.round(((q - g.s) / (g.e - g.s)) * M);
      const fa = g.qa != null ? Math.min(M >> 1, Math.max(0, at(g.qa))) : 0, fb = g.qb != null ? Math.max(fa + 2 * F, Math.min(M, at(g.qb))) : M;
      const y = i => (i >= 0 && i <= L ? D[i] : 0);
      for (let f = f0; f < f1; f++) {
        if (f < fa || f >= fb) { x[f - f0] = 0; continue; }
        const p = a + f * step;
        let b = Math.floor(p), q = Math.round((p - b) * PH), s = 0;
        if (q === PH) { q = 0; b++; }
        b -= TAPS / 2 - 1;
        q *= TAPS;
        if (b >= 0 && b + TAPS <= L) for (let j = 0; j < TAPS; j++) s += D[b + j] * KERN[q + j];
        else for (let j = 0; j < TAPS; j++) s += y(b + j) * KERN[q + j];
        if (f < fa + F) s *= (f - fa + 0.5) / F;
        if (f >= fb - F) s *= (fb - f - 0.5) / F;
        x[f - f0] = s / 32768;
      }
      return buf;
    }
    /** The sound from preview time t: a new run, on its own gain (faded in, and out when it ends). */
    function begin(t) {
      quiet();
      level(false);
      wd.T = -1; wd.Tat = performance.now(); // (what is heard has just been moved)
      const p = at(t);
      ses = { g: ac.createGain(), items: [], src: p.t, out: t, j: p.i, pcm: api.pcm(), cur: null, end: null, armed: false, t: performance.now() };
      ses.g.gain.value = 0;
      ses.g.connect(out);
      // the bar dragged while it plays: the sound starts again once the drag rests
      const s = ses, now = performance.now();
      if (now - began < 150) setTimeout(() => arm(s), 120); else arm(s);
      began = now;
    }
    /** Once the audio runs: the first buffers, a moment from now. */
    function arm(s) {
      if (s !== ses || s.armed) return;
      if (ac.state !== 'running') { ac.resume().then(() => arm(s), () => {}); return; }
      wake(); // (it may say 'running' and not be: ticking() sees to that)
      s.armed = true;
      const R = ac.sampleRate, g = P[s.j], f0 = Math.ceil((ac.currentTime + 0.04) * R);
      s.g.gain.setValueAtTime(0, f0 / R);
      s.g.gain.linearRampToValueAtTime(1, f0 / R + FADE);
      s.cur = { j: s.j, f: Math.min(frames(g, R) - 1, Math.round(((s.src - g.s) / (g.e - g.s)) * frames(g, R))), at: f0 };
      fill();
    }
    /** Schedules what plays in the next LOOK seconds (on each animation frame), back to back, each
     *  buffer on the frame where the one before ends. */
    function fill() {
      const s = ses;
      if (!s?.cur || !ac) return;
      const R = ac.sampleRate, now = ac.currentTime * R, until = now + LOOK * R;
      // late (the page was held up for a second): what follows starts a little later, never on top
      if (s.cur.at < now + 0.01 * R) s.cur.at = Math.ceil(now + 0.02 * R);
      while (s.cur && s.cur.at < until) {
        const { j, f, at: a0 } = s.cur, g = P[j], M = frames(g, R);
        let f1 = Math.min(M, f + CH * R);
        if (M - f1 < 0.4 * R) f1 = M; // no small leftover buffer
        const n = ac.createBufferSource();
        n.buffer = chunk(s.pcm, g, M, f, f1, R);
        n.connect(s.g);
        n.start(a0 / R);
        n.onended = () => n.disconnect();
        const d = g.e - g.s, a = g.s + (f / M) * d, b = g.s + (f1 / M) * d;
        const it = { n, j, a, b, at: a0, end: a0 + f1 - f, out: g.t0 + (a - g.s), fo: f1 === M };
        s.items.push(it);
        window.__pvLog?.push({ at: it.at / R, end: it.end / R, a, b, s: g.s, e: g.e, R });
        s.cur = f1 < M ? { j, f: f1, at: it.end } : j + 1 < P.length ? { j: j + 1, f: 0, at: it.end } : null;
        if (!s.cur) s.end = it.end;
      }
      // what was heard a while ago is let go
      while (s.items.length > 1 && s.items[0].end < now - 2 * R) s.items.shift();
    }
    /** The context's time of what is heard now (what is computed now comes out a little later). */
    function heard() {
      const ts = ac.getOutputTimestamp?.(), now = performance.now();
      if (ts && ts.performanceTime > 0 && ts.contextTime > 0) return Math.min(ac.currentTime, ts.contextTime + Math.max(0, now - ts.performanceTime) / 1000);
      return ac.currentTime - (ac.outputLatency || ac.baseLatency || 0);
    }
    /** What is heard now: its source time and preview time; `wait` before it starts, `done` after. */
    function where() {
      const s = ses, I = s.items, h = heard() * ac.sampleRate;
      if (!I.length || h < I[0].at) return { wait: true, src: s.src, out: s.out };
      if (!s.cur && h >= s.end) return { done: true };
      let i = I.length - 1;
      while (i > 0 && I[i].at > h) i--;
      const it = I[i], src = it.a + Math.min(1, (h - it.at) / (it.end - it.at)) * (it.b - it.a);
      return { src, out: it.out + (src - it.a) };
    }
    /** Ends the run of sound: a fade of a few ms, then its buffers are let go. */
    function quiet() {
      const s = ses;
      ses = null;
      if (!s) return;
      try {
        const n = ac.currentTime;
        s.g.gain.cancelScheduledValues(n);
        s.g.gain.setTargetAtTime(0, n, 0.003);
        for (const it of s.items) try { it.n.stop(n + 0.03); } catch (e) { /* ended */ }
      } catch (e) { /* the context is closed */ }
      window.__pvLog?.push({ quiet: ac?.currentTime });
      setTimeout(() => { try { s.g.disconnect(); } catch (e) { /* gone */ } }, 150);
    }
    /** The cut changed while the sound plays: what is playing now goes on if the new cut keeps it,
     *  and what follows is scheduled again; else the sound starts again from the same moment. */
    function moved() {
      const s = ses;
      window.__pvLog?.push({ moved: ac.currentTime, P: P.map(g => ({ s: g.s, e: g.e, qa: g.qa, qb: g.qb })) });
      if (!s?.armed) { if (s) begin(outOf(s.src) ?? 0); return; }
      const R = ac.sampleRate, soon = (ac.currentTime + 0.03) * R;
      const keep = s.items.filter(it => it.at < soon);
      for (const it of s.items) if (it.at >= soon) try { it.n.stop(); } catch (e) { /* ended */ }
      s.items = keep;
      const last = keep.at(-1), p = where();
      const j = last ? P.findIndex(g => g.s <= last.a + 1e-3 && last.b <= g.e + 1e-3) : -1;
      if (p.done || j < 0 || (last.fo && Math.abs(P[j].e - last.b) > 2e-3)) {
        const x = outOf(p.done ? Infinity : p.src);
        if (x == null) stop(total); else begin(x);
        return;
      }
      for (const it of keep) { const g = P.find(x => x.s <= it.a + 1e-3 && it.b <= x.e + 1e-3); if (g) it.out = g.t0 + (it.a - g.s); }
      const g = P[j], M = frames(g, R);
      s.cur = Math.abs(g.e - last.b) <= 2e-3 ? (j + 1 < P.length ? { j: j + 1, f: 0, at: last.end } : null)
        : { j, f: Math.round(((last.b - g.s) / (g.e - g.s)) * M), at: last.end };
      s.end = s.cur ? null : last.end;
      fill();
    }

    // ---- the picture

    // how long a waiting video takes to move once told to play, and a playing one to land after a
    // seek: each is sent that much ahead. And how long a paused one takes to get somewhere (prepLag):
    // the waiting video is sent where the sound will be by the time it is there. Each learns.
    let startLag = 0.04, seekLag = 0.12, prepLag = 0.15;
    const qAt = x => { for (let i = 0; i < Q.length; i++) if (x < Q[i].e - 1e-3) return i; return Q.length - 1; };
    const ready = el => el.readyState >= 2 && !el.seeking && !el._warm;
    /** Sends a video to t, inside picture stretch i. */
    function place(el, i, t) {
      const g = Q[i];
      el._k = g.s;
      el._at = clamp(t, g.s, Math.max(g.s, g.e - 0.04));
      el._sent = performance.now();
      el._rd = false;
      moveTo(el, el._at);
    }
    const speed = (el, r) => { if (Math.abs(el.playbackRate - r) > 0.005) el.playbackRate = r; };
    // A picture a little off is nudged back by its speed, at most once every 400 ms. Some browsers
    // stop the picture for a moment at each change of speed (a rate change made into a seek): once
    // that is seen twice, drift is left to the seeks.
    let nudge = true, stalls = 0;
    function nudgeTo(el, r, now) {
      if (el._rate) {
        const w = el._rate;
        if (now - w.at > 150) {
          el._rate = null;
          if (!el.paused && el.currentTime - w.t < 0.04 && ++stalls >= 2) { nudge = false; window.__pvLog?.push({ nudge: false }); }
        }
      }
      if (!nudge) r = 1;
      if (Math.abs(el.playbackRate - r) <= 0.005 || now - (el._rateAt ?? -1e9) < 400) return;
      el.playbackRate = r;
      el._rateAt = now;
      el._rate = { at: now, t: el.currentTime };
    }
    /** Has it moved since it was told to (its frames, where the browser says)? */
    function moving(el) {
      const c = clock.get(el), g = el._go;
      if (el.paused || el.seeking) return false;
      return c.t != null ? c.at > g.t && c.t > g.from + 0.004 : el.currentTime > g.from + 0.03;
    }
    /** A video that has never played has no frame on an iPhone, and a seek before that can stay
     *  pending: a silent play and pause gives it one. From the tap on play. */
    function warm(el) {
      if (el.readyState >= 2 || el._warm) return;
      el._warm = true;
      el.muted = true;
      const done = () => { el._warm = false; if (!el.paused && !on) el.pause(); still(); };
      el.play().then(() => { el._warm = false; el.pause(); still(); }, done);
      setTimeout(done, 3000);
    }
    /** The waiting video takes over, and plays if the sound does. */
    function swap(p) {
      const old = act;
      act = idle; idle = old;
      act.classList.add('on'); old.classList.remove('on');
      old.pause(); speed(old, 1); old._go = null; old._k = null; old._rate = null;
      if (!p.wait) go(act, 'start');
    }
    function go(el, kind) {
      el.play().catch(() => {});
      el._go = { kind, t: performance.now(), from: el._at ?? el.currentTime };
    }
    /** Where the waiting video should wait, from stretch i: the next stretch, where the sound will
     *  be by the time it can be there (a stretch too short to reach is left out, the picture holds
     *  through it). */
    function next(i, p) {
      for (let j = i + 1; j < Q.length; j++) {
        const n = Q[j], x = Math.max(n.t0 + startLag, p.out + 1.2 * prepLag + startLag);
        if (x < n.t0 + (n.e - n.s) - 0.1 || j === Q.length - 1) return { j, t: n.s + (x - n.t0) };
      }
      return null;
    }
    /** The picture, for what is heard now (p from where()). */
    function picture(p) {
      if (!Q.length) return;
      const now = performance.now(), i = qAt(p.src), g = Q[i], nx = next(i, p);
      if (idle._k != null && !idle._rd && ready(idle)) { idle._rd = true; prepLag = clamp(prepLag + 0.5 * ((now - idle._sent) / 1000 - prepLag), 0.03, 1.5); }
      // the waiting video is useful if it waits between here and there, ahead of the sound
      const ki = idle._k == null ? -1 : Q.findIndex(x => x.s === idle._k);
      const useful = ki >= i && ki <= (nx ? nx.j : i) && idle._at > p.src - 0.05;
      let t = playPos(act, clock.get(act));
      if (act._k !== g.s) {
        if (ki === i && ready(idle) && idle.paused && p.src >= idle._at - startLag - 0.01) { swap(p); t = playPos(act, clock.get(act)); }
        // the cut changed around the video on screen, and it is in the right place still
        else if (!p.wait && act._k != null && !act.paused && Math.abs(p.src - t) < 0.3 && t >= g.s - 0.02 && t < g.e) act._k = g.s;
        // the other video is there or on its way: this one waits, at the end of its own stretch
        else if (!p.wait && useful && (ready(idle) || now - idle._sent < 800)) { /* wait */ }
        else if (ready(act)) { place(act, i, p.src + (p.wait ? startLag : seekLag)); if (!p.wait && !act.paused) act._go = { kind: 'seek', t: now, from: act._at }; t = act._at; }
      }
      if (act._k === g.s && ready(act)) {
        if (p.wait) {
          // the sound starts in a moment: the picture waits at its first frame
          if (!act.paused) act.pause();
          if (Math.abs(act.currentTime - (p.src + startLag)) > 0.1) place(act, i, p.src + startLag);
        } else {
          if (act._go && moving(act)) {
            // how late it was: next time it is sent that much further
            const d = p.src - t;
            if (act._go.kind === 'start') startLag = clamp(startLag + 0.7 * d, 0, 0.35);
            else seekLag = clamp(seekLag + 0.7 * d, 0, 0.6);
            act._go = null;
          } else if (act._go && now - act._go.t > 1500) act._go = null;
          const d = p.src - t;
          if (t >= g.e - 0.02) { if (!act.paused) act.pause(); } // at its end before the sound: waits there
          else if (Math.abs(d) > (nudge ? 0.3 : 0.15) && !act._go && now - act._sent > 300) {
            place(act, i, p.src + seekLag);
            if (act.paused) go(act, 'seek'); else act._go = { kind: 'seek', t: now, from: act._at };
          } else {
            if (act.paused) go(act, 'start');
            // a little off: a little faster or slower until it is back
            if (!act._go) nudgeTo(act, Math.abs(d) < 0.012 ? 1 : Math.abs(d) > 0.035 ? 1 + Math.round(clamp(2 * d, -0.25, 0.25) * 40) / 40 : act.playbackRate, now);
          }
        }
      } else if (act._k != null && !p.wait) {
        // waiting for the other video: on to the end of its own stretch at most
        const ga = Q.find(x => x.s === act._k);
        if ((!ga || t >= ga.e - 0.02) && !act.paused) act.pause();
      }
      // the next stretch, ready in the other video
      if (nx && !(useful && !(ki === i && act._k === g.s)) && ready(idle) && idle.paused) place(idle, nx.j, nx.t);
    }
    /** Not playing: the frame at the preview's time. */
    function still() {
      if (on || !Q.length || !ready(act)) return;
      const x = at(T).t, i = qAt(x);
      if (act._k !== Q[i].s || Math.abs(act.currentTime - x) > 0.05) place(act, i, x);
    }

    // ---- without Web Audio: one video with its sound, a seek at each join

    function elTick() {
      if (act._to != null) return true; // started, not moved into its stretch yet (muted until then)
      if (act.seeking && performance.now() - (act._seekAt ?? -1e9) < 1500) { act.muted = true; return true; }
      if (act.paused) return true;
      const t = playPos(act, clock.get(act));
      let g = P[k];
      if (!g || t >= g.e + 0.3 || t < g.s - 0.3) {
        // out of its stretch (a seek from the bar, a change to the cut): on to the one it is in, or the next
        const j = P.findIndex(x => x.e - 0.03 > t);
        if (j < 0) { stop(total); return false; }
        k = j; g = P[j];
        if (t < g.s - 0.05) { act.muted = true; moveTo(act, g.s); T = g.t0; return true; }
      }
      if (t >= g.e - 0.012) {
        if (k + 1 >= P.length) { stop(total); return false; }
        k++; g = P[k];
        act.muted = true; moveTo(act, g.s); T = g.t0;
        return true;
      }
      act.muted = t < g.s - 0.02; // heard only inside what stays
      T = g.t0 + clamp(t - g.s, 0, g.e - g.s);
      return true;
    }

    // ---- both

    function tick() {
      praf = 0;
      if (!on) return;
      if (mode === 'wa') {
        if (!ses) { stop(); return; }
        if (!ticking()) { labels(); praf = requestAnimationFrame(tick); return; }
        fill();
        const p = where();
        if (p.done) { stop(total); return; }
        // the clock runs but what is heard stands still (whatever the reason): after 1.5 s the
        // video's own sound takes over, as for a clock that stands still
        const now = performance.now();
        if (Math.abs(p.out - wd.T) > 1e-3) { wd.T = p.out; wd.Tat = now; }
        else if (now - wd.Tat > 1500) { window.__pvLog?.push({ still: p.out }); fallback(); labels(); praf = requestAnimationFrame(tick); return; }
        T = p.out;
        picture(p);
      } else if (!elTick()) return;
      labels();
      praf = requestAnimationFrame(tick);
    }
    const follow = () => { if (on && !praf) praf = requestAnimationFrame(tick); };
    function set(S) {
      const old = P;
      P = [];
      // stretches that touch play as one
      for (const g of [...S].sort((a, b) => a.s - b.s)) {
        const l = P.at(-1);
        if (l && g.s - l.e < 0.002) { l.e = Math.max(l.e, g.e); l.qb = g.qb; } else if (g.e - g.s > 0.002) P.push({ s: g.s, e: g.e, qa: g.qa, qb: g.qb });
      }
      let acc = 0;
      for (const g of P) { g.t0 = acc; acc += g.e - g.s; }
      total = acc;
      Q = [];
      for (const g of P) { const l = Q.at(-1); if (l && g.s - l.e < JOIN) l.e = g.e; else Q.push({ s: g.s, e: g.e, t0: g.t0 }); }
      $('outPrev').classList.toggle('empty', !P.length);
      const same = P.length === old.length && P.every((g, i) => Math.abs(g.s - old[i].s) < 1e-4 && Math.abs(g.e - old[i].e) < 1e-4 && g.qa === old[i].qa && g.qb === old[i].qb);
      if (!same) {
        if (!P.length) stop(0);
        else if (on && mode === 'wa') moved();
        else if (on) k = Math.max(0, P.findIndex(g => g.e > playPos(act, clock.get(act)) + 0.01));
        else { T = Math.min(T, total); still(); }
      }
      // the level follows the cut (and the clean-up: measured with it or without)
      level(true);
      route();
      labels();
    }
    function stop(t) {
      on = false;
      quiet();
      for (const el of els) { el.pause(); speed(el, 1); el._go = null; el._rate = null; }
      if (t != null) T = t;
      // at the end, the waiting video goes to the start: playing again is a switch, not a seek
      if (t === total && Q.length && mode === 'wa' && ready(idle)) place(idle, 0, Q[0].s + startLag);
      // the audio hardware is let go (an iPhone lets other apps play again)
      clearTimeout(rest);
      if (ac && ac.state === 'running') rest = setTimeout(() => { if (!on && ac && ac.state === 'running') ac.suspend().catch(() => {}); }, 500);
      labels();
    }
    btn.addEventListener('click', () => {
      if (!P.length) return;
      if (on) { stop(); return; }
      if (T >= total - 0.05) T = 0;
      v.pause();
      mode = sound(api.pcm?.()) ? 'wa' : 'el';
      on = true;
      if (mode === 'wa') {
        // (a play in the tap itself lets a video play with its sound later, should the Web Audio
        // clock not run: an iPhone lets sound start only from a tap)
        for (const el of els) { el.muted = true; warm(el); if (!el._tapped && el.readyState >= 2) { el._tapped = true; el.play().catch(() => {}); el.pause(); } }
        begin(T);
      } else {
        const p = at(T);
        k = p.i;
        idle.pause();
        // muted until it is in the stretch, so no cut moment is heard first
        act.muted = false;
        playFrom(act, p.t, true);
      }
      labels();
      follow();
    });
    bar.addEventListener('input', () => {
      if (!P.length) return;
      T = (bar.value / 1000) * total;
      if (on && mode === 'wa') begin(T);
      else if (on) { const p = at(T); k = p.i; act.muted = true; moveTo(act, p.t); }
      else { warm(act); still(); }
      labels();
    });
    for (const el of els) {
      el.addEventListener('playing', follow);
      // paused from outside (another app's sound, the lock screen): the preview stops
      el.addEventListener('pause', () => { if (mode === 'el' && el === act && on && el._to == null && !el._warm) stop(); });
      el.addEventListener('loadeddata', still);
      // the bar moved on while it was seeking: on to where the bar is now
      el.addEventListener('seeked', () => { if (el === act) still(); });
    }
    // a tab put away stops the preview (its timers slow down, and the sound would break up)
    document.addEventListener('visibilitychange', () => { if (document.hidden && on) stop(); });
    pauseHidden([A0.parentElement], () => { if (on) stop(); });
    const each = f => { for (const el of els) f(el); };
    return {
      set, pause: () => { if (on) stop(); },
      load: url => { stop(); each(el => { el.src = firstFrame(url); el._warm = false; el._k = null; }); T = 0; P = []; Q = []; total = 0; labels(); },
      // gives back the decoders and the audio, keeping the place: back() picks up where it was
      free: () => {
        stop();
        each(el => { el.removeAttribute('src'); el.load(); el._warm = false; el._k = null; });
        if (ac) { ac.close().catch(() => {}); ac = null; out = undo = lim = null; }
        labels();
      },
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
      preview.set(api.cut?.() ?? segs);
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
