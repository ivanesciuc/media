// The review step: the original video over a timeline of the whole video, and a preview of the cut
// below it.
//
// The timeline works like a phone video editor's. The playhead stays in the middle and the track
// moves under it: swipe the track (or drag it with the mouse) to scrub, press play and it follows.
// The stretches that stay in the video are green bars over the audio's waveform, and their edges can
// be dragged to make them longer or shorter; letting go of an edge plays the moment around it. The
// video darkens wherever the cut leaves it out. Under the bars, a strip with the language of each
// piece, red where Whisper is unsure (the question for it shows up when the playhead gets there),
// and the transcript's words when zoomed in. A strip above shows the whole video at once.
//
// The timeline is drawn on canvases, so an hour-long sermon is as light as a minute; only the edge
// handles near the view are elements. The page gives the data through `api` (see app.js) and gets
// the user's edits back as {keep, s, e} stretches (applyEdits in analyze.js).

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
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1.5;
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
    if (seeking || v.readyState < 1) return;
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
    if (fast && typeof v.fastSeek === 'function') v.fastSeek(w); else v.currentTime = w;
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
    v.currentTime = cur;
    v.play().catch(() => {});
  }

  function tick() {
    raf = 0;
    if (v.paused) return;
    // while a seek is still landing, the playhead stays where it was sent
    if (v.seeking) { raf = requestAnimationFrame(tick); return; }
    const t = v.currentTime;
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
    // from a moment before the stretch (jumps to a question start a second early) to just after it
    const d = doubts.find(x => x.open && t >= x.s - 1.2 && t <= x.e + 0.6) || null;
    if (d?.rec !== askRec?.rec || d?.open !== askRec?.open) ask(d);
  }

  /** Whisper's question for the stretch under the playhead. */
  function ask(d) {
    askRec = d;
    const box = $('edAsk');
    if (!d) { box.hidden = true; return; }
    box.replaceChildren(
      el('p', {}, api.t('askLang', { lang: api.t('lang.' + api.keep()) })),
      el('div', { class: 'row' },
        el('button', { class: 'btn sm primary', type: 'button', onclick: () => api.answer(d.rec, true) }, api.t('keep')),
        el('button', { class: 'btn sm', type: 'button', onclick: () => api.answer(d.rec, false) }, api.t('cut')),
        el('button', { class: 'btn sm ghost', type: 'button', onclick: () => listen(d.s - 1, d.e + 1) }, '↺ ' + api.t('listen'))));
    box.hidden = false;
  }

  /** Keep the stretch under the playhead (the piece it is in, else a second each side), or cut it. */
  function toggleHere() {
    const k = segAt(cur);
    if (k >= 0) { api.edit({ keep: false, s: segs[k].s, e: segs[k].e }); return; }
    const p = api.pieceAt(cur);
    const prev = segs.filter(g => g.e <= cur).at(-1), next = segs.find(g => g.s > cur);
    const s = p ? p.s : Math.max(prev ? prev.e : 0, cur - 1), e = p ? p.e : Math.min(next ? next.s : dur, cur + 1);
    api.edit({ keep: true, s: Math.max(0, s), e: Math.min(dur, e) });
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
      userSeek(t0 + (e.clientX - r.left) / pps);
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
    if (Math.abs(v.currentTime - cur) > 0.05) v.currentTime = cur;
    v.play().catch(() => {});
  });
  $('edPrev').addEventListener('click', () => jumpCut(-1));
  $('edNext').addEventListener('click', () => jumpCut(1));
  $('edIn').addEventListener('click', () => setZoom(pps * 1.6));
  $('edOut').addEventListener('click', () => setZoom(pps / 1.6));
  $('edToggle').addEventListener('click', toggleHere);
  $('edUndo').addEventListener('click', () => api.undo());

  const playBtn = () => {
    const b = $('edPlay');
    b.classList.toggle('playing', !v.paused);
    b.setAttribute('aria-label', api.t(v.paused ? 'play' : 'pause'));
  };
  v.addEventListener('play', () => { preview.pause(); playBtn(); if (!raf) raf = requestAnimationFrame(tick); });
  v.addEventListener('pause', () => { playBtn(); frameUI(cur); });
  // iOS shows a video black until it is asked for a frame: a seek asks for one
  v.addEventListener('loadedmetadata', () => { if (!dur) { dur = v.duration; layout(); } seekTo(want ?? Math.max(cur, 0.001), false); });
  new ResizeObserver(() => layout()).observe(track);

  // ---------------------------------------------------------------- the preview of the cut

  const preview = (() => {
    const pv = $('cutVideo'), btn = $('cutPlay'), bar = $('cutSeek');
    let P = [], total = 0, k = 0, T = 0, praf = 0, primed = false;
    const at = x => {
      for (let i = 0; i < P.length; i++) if (x < P[i].t0 + (P[i].e - P[i].s) - 1e-3) return { i, t: P[i].s + Math.max(0, x - P[i].t0) };
      return { i: Math.max(0, P.length - 1), t: P.at(-1)?.e ?? 0 };
    };
    const labels = () => {
      $('cutTime').textContent = mmss(T);
      $('cutTotal').textContent = mmss(total);
      bar.value = total ? Math.round((T / total) * 1000) : 0;
      btn.classList.toggle('playing', !pv.paused);
      btn.setAttribute('aria-label', api.t(pv.paused ? 'play' : 'pause'));
      btn.disabled = bar.disabled = !P.length;
    };
    const prime = () => { if (!primed && P.length && pv.readyState >= 1) { primed = true; pv.currentTime = P[0].s; } };
    function set(S) {
      // stretches less than a few frames apart play as one
      P = [];
      for (const g of S) { const last = P.at(-1); if (last && g.s - last.e < 0.08) last.e = g.e; else P.push({ s: g.s, e: g.e }); }
      let acc = 0;
      for (const g of P) { g.t0 = acc; acc += g.e - g.s; }
      total = acc;
      if (!pv.paused) {
        // carry on from the same moment, or from the next stretch if it was just cut
        const t = pv.currentTime, i = P.findIndex(g => g.e > t + 0.01);
        if (i < 0) { pv.pause(); T = total; } else { k = i; if (t < P[i].s) pv.currentTime = P[i].s; }
      } else { T = Math.min(T, total); prime(); }
      $('outPrev').classList.toggle('empty', !P.length);
      labels();
    }
    function ptick() {
      praf = 0;
      if (pv.paused) return;
      const g = P[k], t = pv.currentTime;
      if (!g) { pv.pause(); return; }
      if (t >= g.e - 0.03) {
        k++;
        if (k >= P.length) { pv.pause(); T = total; labels(); return; }
        pv.currentTime = P[k].s;
        T = P[k].t0;
      } else if (t < g.s - 0.3) pv.currentTime = g.s;
      else T = g.t0 + Math.max(0, t - g.s);
      labels();
      praf = requestAnimationFrame(ptick);
    }
    btn.addEventListener('click', () => {
      if (!P.length) return;
      if (!pv.paused) { pv.pause(); return; }
      if (T >= total - 0.05) T = 0;
      const p = at(T);
      k = p.i;
      pv.currentTime = p.t;
      pv.play().catch(() => {});
    });
    bar.addEventListener('input', () => {
      if (!P.length) return;
      T = (bar.value / 1000) * total;
      const p = at(T);
      k = p.i;
      pv.currentTime = p.t;
      labels();
    });
    pv.addEventListener('play', () => { v.pause(); labels(); if (!praf) praf = requestAnimationFrame(ptick); });
    pv.addEventListener('pause', labels);
    pv.addEventListener('loadedmetadata', prime);
    return {
      set, pause: () => pv.pause(),
      load: url => { pv.src = url; primed = false; T = 0; P = []; total = 0; labels(); },
      // gives back the decoder, keeping the place: back() picks up where it was
      free: () => { pv.pause(); pv.removeAttribute('src'); pv.load(); primed = false; T = 0; k = 0; labels(); },
      back: url => { if (!pv.getAttribute('src')) { pv.src = url; } },
    };
  })();

  // ---------------------------------------------------------------- what the page calls

  let url = null, freed = false;
  return {
    /** A new video. */
    load(u, duration) {
      url = u; freed = false;
      v.src = url;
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
        v.src = url;
        v.addEventListener('loadedmetadata', () => seekTo(cur), { once: true });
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
      const open = doubts.filter(d => d.open);
      const d = open.find(x => x.s > cur + 0.3) || open[0];
      if (d) listen(d.s - 1, d.e + 1);
    },
  };
}
