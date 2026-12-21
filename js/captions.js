// Caption engines ported from the video-editor skill (scripts/zionvideo/captions.py) to canvas.
// Words (output time) + a style -> positioned tokens -> drawn on any 2D context at time t, so the
// style samples, the preview and the final render all come from the same code.
//   phrase  one block of 1-2 lines per spoken phrase, hard cut (clip, stage)
//   stack   words pile up one per line beside the speaker, phrases with a keyword in red (convocacao)
//   spread  words spread across the frame, a giant red condensed-serif keyword rising in (altar)
//   build   lowercase words appear one by one in a block beside the speaker, serif keywords (hangout)
import { COLORS, FONT_ROLES } from './brand-data.js';

export const STOP = new Set(`a o e é as os um uma uns umas de do da dos das em no na nos nas por pelo pela pelos pelas para pra pro
com sem que se sua seu suas seus te tu ti me mim meu minha nós nos vós você vocês ele ela eles elas isso isto aquilo
esse essa este esta aquele aquela mas mais ou já não sim também então quando onde como porque pois só muito muita
tem ter foi ser está estar vai vou vamos era há ao aos à às lá aqui ali eu lhe the and of to in is it you
y el la los las un una unos unas del al en por para con sin que se su sus te tú ti me mí mi yo él ella ellos ellas
eso esto ese esa este esta pero más o ya no sí también entonces cuando donde como porque solo muy tiene ser es está
va voy vamos era hay le lo nos a an be are was were we they he she his her my your our their this that with for on at
by from as or but not so if do does did have has had will just all can i me him them us`.split(/\s+/));
export const PROPER = new Set(['deus', 'jesus', 'cristo', 'espirito', 'senhor', 'pai', 'biblia', 'jave', 'yahweh',
  'emanuel', 'israel', 'god', 'christ', 'lord', 'holy', 'spirit', 'dios', 'senor', 'espiritu']);

export const norm = s => s.normalize('NFD').toLowerCase().replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}']/gu, '');
const easeOut = p => 1 - (1 - p) ** 3;
const color = c => (c && c.startsWith('#') ? c : COLORS[c] || '#ffffff');

function applyCase(text, kase, proper = false) {
  if (kase === 'lower_proper') {
    if (PROPER.has(norm(text))) return text[0].toUpperCase() + text.slice(1);
    return proper ? text : text.toLowerCase();
  }
  if (kase === 'upper') return text.toUpperCase();
  if (kase === 'lower') return text.toLowerCase();
  if (kase === 'title') return text[0].toUpperCase() + text.slice(1);
  return text;
}

// ------------------------------------------------------------------------------- metrics

const mc = (typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(8, 8) : document.createElement('canvas')).getContext('2d');
const capCache = new Map();
const fontOf = (role, em) => `${em}px "${FONT_ROLES[role].family}"`;
export function width(text, role, em, tr = 0, sx = 1) {
  if (!text) return 0;
  mc.font = fontOf(role, 100);
  return (mc.measureText(text).width / 100 * em + tr * em * [...text].length) * sx;
}
export function capPx(role, em) {
  if (!capCache.has(role)) {
    mc.font = fontOf(role, 100);
    capCache.set(role, mc.measureText('H').actualBoundingBoxAscent / 100);
  }
  return capCache.get(role) * em;
}

/** Loads the caption fonts (FontFace API) so measuring and drawing use them. */
export async function loadFonts(base = new URL('../assets/fonts/', import.meta.url).href) {
  const jobs = Object.values(FONT_ROLES).map(async r => {
    if ([...document.fonts].some(f => f.family === r.family || f.family === `"${r.family}"`)) return;
    const f = new FontFace(r.family, `url(${base}${r.file})`);
    await f.load();
    document.fonts.add(f);
  });
  await Promise.all(jobs);
  capCache.clear();
}

// ------------------------------------------------------------------------------- words -> chunks

function prepare(words, cfg) {
  const out = [];
  for (const w of words) {
    let t = (w.w || '').trim();
    if (cfg.strip_punct !== false) t = t.replace(/^[,.;:!?"“”…]+|[,.;:!?"“”…]+$/g, '').trim();
    if (!t) continue;
    const prev = out.length ? out.at(-1).raw.trim() : '.';
    out.push({ w: t, s: w.s, e: w.e, raw: w.w, proper: /^\p{Lu}/u.test(t) && !/[.!?]$/.test(prev), emph: !!w.emph });
  }
  return out;
}

/** One keyword roughly every `every` seconds when the user picked none. */
export function autoEmphasis(words, every = 4.5) {
  let last = -99;
  for (const w of words) {
    const n = norm(w.w);
    if (n.length >= 5 && !STOP.has(n) && w.s - last >= every) { w.emph = true; last = w.s; }
  }
  return words;
}

function spreadBreak(cur) {
  const idx = cur.map((x, i) => (x.emph ? i : -1)).filter(i => i >= 0);
  return idx.length >= 2 || (idx.length && cur.length - idx.at(-1) > 3);
}

function chunk(words, cfg) {
  const maxWords = cfg.max_words ?? 5, maxChars = (cfg.max_chars_line ?? 18) * (cfg.max_lines ?? 2);
  const chunks = [];
  let cur = [];
  for (const w of words) {
    if (cur.length) {
      const gap = w.s - cur.at(-1).e;
      const chars = cur.reduce((a, x) => a + x.w.length + 1, 0) + w.w.length;
      const prev = (cur.at(-1).raw || cur.at(-1).w).trim();
      const sentence = /[.!?]$/.test(prev), clause = /[;:,]$/.test(prev);
      if (cur.length >= maxWords || chars > maxChars || gap > 0.45 || sentence || (clause && cur.length >= 2)
        || (cfg.engine === 'spread' && w.emph && spreadBreak(cur))) {
        chunks.push(cur);
        cur = [];
      }
    }
    cur.push(w);
  }
  if (cur.length) chunks.push(cur);
  const merged = [];
  chunks.forEach((c, i) => {
    const lone = c.length === 1 && STOP.has(norm(c[0].w)) && norm(c[0].w).length <= 3;
    if (lone && i + 1 < chunks.length && chunks[i + 1][0].s - c[0].e < 0.5) { chunks[i + 1] = c.concat(chunks[i + 1]); return; }
    if (lone && merged.length) { merged[merged.length - 1] = merged.at(-1).concat(c); return; }
    merged.push(c);
  });
  return merged.map((c, i) => {
    const s = c[0].s - 0.04;
    let e = c.at(-1).e + 0.15;
    if (i + 1 < merged.length) {
      const nxt = merged[i + 1][0].s - 0.04;
      if (nxt - e < (cfg.gap_close ?? 0.25)) e = nxt;
      e = Math.min(e, nxt);
    }
    return { words: c, s, e: Math.max(e, s + (cfg.min_dur ?? 0.3)) };
  });
}

// ------------------------------------------------------------------------------- layout helpers

const wordGap = (role, em, tr, sx = 1, minEm = 0) => Math.max(width(' ', role, em, 0, sx) + tr * em, minEm * em * sx);
const lineWidth = (items, minSpace = 0) => items.reduce((w, it, i) =>
  w + width(it.text, it.role, it.em, it.tr, it.sx) + (i < items.length - 1 ? wordGap(it.role, it.em, it.tr, it.sx, minSpace) : 0), 0);

function balanceLines(words, fits, maxLines) {
  const n = words.length;
  if (maxLines <= 1 || fits(words)) return [words];
  let best = null;
  for (let i = 1; i < n; i++) {
    const parts = [words.slice(0, i), words.slice(i)];
    const score = Math.max(...parts.map(p => fits(p, true)));
    if (parts.every(p => fits(p)) && (!best || score < best[0])) best = [score, parts];
  }
  if (best) return best[1];
  let pick = [words], ps = Infinity;
  for (let i = 1; i < n; i++) {
    const parts = [words.slice(0, i), words.slice(i)];
    const sc = Math.max(...parts.map(p => fits(p, true)));
    if (sc < ps) { ps = sc; pick = parts; }
  }
  return pick;
}

const tok = o => ({ an: 1, tr: 0, sx: 1, sy: 1, layer: 1, anim: 'cut', shadow: null, alpha: 0, ...o });

// ------------------------------------------------------------------------------- engines

function engPhrase(C, chunks) {
  const c = C.cfg, toks = [];
  const role = c.font, em = C.px(c.size);
  const erole = c.emphasis_font || role, eem = C.px(c.emphasis_size ?? c.size);
  const tr = c.tracking || 0, etr = c.emphasis_tracking ?? tr;
  const maxw = C.W * (c.max_width ?? 0.86), ws = c.word_space || 0;
  const item = (w, k = 1) => (w.emph && c.emphasis_font
    ? { text: applyCase(w.w, c.emphasis_case || c.case, w.proper), role: erole, em: eem * k, tr: etr, sx: 1 }
    : { text: applyCase(w.w, c.case), role, em: em * k, tr, sx: 1 });
  for (const ch of chunks) {
    const fits = (wds, measure) => {
      const wd = lineWidth(wds.map(w => item(w)), ws);
      return measure ? wd : wd <= maxw && wds.map(w => w.w).join(' ').length <= (c.max_chars_line ?? 99);
    };
    const lines = balanceLines(ch.words, fits, c.max_lines ?? 2);
    const widest = Math.max(...lines.map(l => lineWidth(l.map(w => item(w)), ws)));
    const k = widest ? Math.max(0.7, Math.min(1, maxw / widest)) : 1;
    const cap = capPx(role, em * k), adv = em * k * (c.line_height ?? 1);
    const y0 = C.H * C.y(c.y) - (cap + adv * (lines.length - 1)) / 2 + cap;
    lines.forEach((l, li) => {
      const items = l.map(w => item(w, k));
      let x = C.W / 2 - lineWidth(items, ws) / 2;
      items.forEach((it, i) => {
        const w = l[i];
        toks.push(tok({ ...it, color: w.emph ? (c.emphasis_color || c.color) : c.color, x, y: y0 + li * adv,
          start: ch.s, end: ch.e, anim: c.animation || 'cut', shadow: c.shadow }));
        x += width(it.text, it.role, it.em, it.tr) + wordGap(it.role, it.em, it.tr, 1, ws);
      });
    });
  }
  return toks;
}

function engStack(C, chunks) {
  const c = C.cfg, toks = [];
  const role = c.font, em = C.px(c.size), tr = c.tracking || 0;
  const cap = capPx(role, em), adv = cap * (c.line_pitch ?? 1.17);
  const margin = C.W * (c.x_margin ?? 0.06), jitter = c.jitter ?? 0.18;
  chunks.forEach((ch, n) => {
    const words = ch.words;
    const col = words.some(w => w.emph) ? c.emphasis_color : c.color;
    const side = C.side(ch.s);
    const texts = words.map(w => applyCase(w.w, c.case));
    const anim = c.animation || 'cut', sh = c.shadow;
    if (words.length <= (c.row_words ?? 3) && texts.join('').length <= (c.row_chars ?? 18)) {
      const gap = em * (c.row_gap ?? 0.55);
      const wsz = texts.map(t => width(t, role, em, tr));
      const total = wsz.reduce((a, b) => a + b, 0) + gap * (wsz.length - 1);
      let x = side === 'left' ? margin : C.W - margin - total;
      x = side === 'left' ? Math.min(x, C.W / 2 - total * 0.1) : Math.max(x, C.W / 2 - total * 0.9);
      const base = C.H * C.y(c.row_y ?? 0.32) + cap / 2;
      texts.forEach((t, i) => {
        toks.push(tok({ text: t, role, em, tr, color: col, x, y: base, start: Math.max(ch.s, words[i].s - 0.03), end: ch.e, anim, shadow: sh }));
        x += wsz[i] + gap;
      });
      return;
    }
    const lines = [];
    words.forEach((w, i) => {
      const t = texts[i], last = lines.at(-1);
      if (last && last.n < 2 && t.length <= (c.join_short ?? 4) && last.text.length + t.length <= 8) { last.text += ' ' + t; last.n++; }
      else lines.push({ text: t, s: w.s, n: 1 });
    });
    const block = cap + adv * (lines.length - 1);
    const top = C.H * C.y(c.y) - block / 2;
    const widths = lines.map(l => width(l.text, role, em, tr));
    const colW = Math.max(...widths);
    const cx = side === 'left' ? margin + colW / 2 : C.W - margin - colW / 2;
    lines.forEach((l, i) => {
      const j = (((i * 7 + n * 3) % 5) - 2) / 2 * jitter * em;
      let x = cx - widths[i] / 2 + j;
      x = Math.max(margin * 0.6, Math.min(x, C.W - margin * 0.6 - widths[i]));
      toks.push(tok({ text: l.text, role, em, tr, color: col, x, y: top + cap + i * adv, start: Math.max(ch.s, l.s - 0.03), end: ch.e, anim, shadow: sh }));
    });
  });
  return toks;
}

function engSpread(C, chunks) {
  const c = C.cfg, toks = [];
  const role = c.font, em = C.px(c.size), tr = c.tracking || 0;
  const erole = c.emphasis_font, sx = c.emphasis_scale_x ?? 1, sy = c.emphasis_scale_y ?? 1, etr = c.emphasis_tracking || 0;
  const cy = C.H * C.y(c.y), cap = capPx(role, em), anim = c.animation || 'cut', sh = c.shadow;
  for (const ch of chunks) {
    const words = ch.words;
    const keys = words.map((w, i) => (w.emph ? i : -1)).filter(i => i >= 0).slice(0, 2);
    if (keys.length) {
      const kws = keys.map(i => {
        const t = words[i].w;
        return (c.emphasis_case ?? 'title') === 'title' ? t[0].toUpperCase() + t.slice(1) : applyCase(t, c.emphasis_case);
      });
      let eem = C.px(c.emphasis_size);
      let gap = eem * 0.12 * sx;
      let total = kws.reduce((a, k) => a + width(k, erole, eem, etr, sx), 0) + gap * (kws.length - 1);
      const maxw = C.W * (c.emphasis_max_width ?? 0.84);
      if (total > maxw) { eem *= maxw / total; gap *= maxw / total; total = maxw; }
      const kcap = capPx(erole, eem) * sy, kbase = cy + kcap / 2;
      let x = C.W / 2 - total / 2;
      const boxes = [];
      for (const k of kws) {
        const kw = width(k, erole, eem, etr, sx);
        toks.push(tok({ text: k, role: erole, em: eem, tr: etr, sx, sy, color: c.emphasis_color, x, y: kbase, start: ch.s, end: ch.e, layer: 0, anim: anim + '_key' }));
        boxes.push([x, x + kw]);
        x += kw + gap;
      }
      const groups = [['before', words.slice(0, keys[0])]];
      if (keys.length === 2) groups.push(['between', words.slice(keys[0] + 1, keys[1])]);
      groups.push(['after', words.slice(keys.at(-1) + 1)]);
      for (const [kind, ws] of groups) {
        if (!ws.length) continue;
        const text = ws.map(w => applyCase(w.w, c.case)).join(' ');
        // a long run of words beside the keyword is set smaller rather than run off the frame
        const gem = em * Math.min(1, C.W * 0.84 / Math.max(1, width(text, role, em, tr)));
        const lw = width(text, role, gem, tr);
        let gx, base;
        if (kind === 'before') {
          gx = Math.max(C.W * 0.08, Math.min(boxes[0][0] + (boxes[0][1] - boxes[0][0]) * 0.12, C.W * 0.5 - lw * 0.6));
          base = keys.length === 1 ? kbase - kcap * 0.62 : kbase + cap * 1.25;
          if (keys.length === 2) gx = Math.max(C.W * 0.08, boxes[0][0]);
        } else if (kind === 'between') {
          gx = (boxes[0][1] + boxes[1][0]) / 2 - lw / 2;
          base = kbase - kcap * 0.78;
        } else {
          const b = boxes.at(-1);
          gx = Math.min(C.W * 0.92 - lw, Math.max(C.W * 0.5 - lw * 0.2, b[1] - lw - (b[1] - b[0]) * 0.08));
          base = kbase - kcap * 0.3;
        }
        gx = Math.max(C.W * 0.08, Math.min(gx, C.W * 0.92 - lw));
        toks.push(tok({ text, role, em: gem, tr, color: c.color, x: gx, y: base, start: ch.s, end: ch.e, anim, shadow: sh, layer: 2 }));
      }
      continue;
    }
    const texts = words.map(w => applyCase(w.w, c.case));
    const full = texts.join(' ');
    if (width(full, role, em, tr) <= C.W * (c.line_max_width ?? 0.78)) {
      const lw = width(full, role, em, tr);
      toks.push(tok({ text: full, role, em, tr, color: c.color, x: C.W / 2 - lw / 2, y: cy + cap / 2, start: ch.s, end: ch.e, anim, shadow: sh }));
      continue;
    }
    const per = texts.length <= 4 ? 2 : 3;
    const rows = [];
    for (let i = 0; i < texts.length; i += per) rows.push(texts.slice(i, i + per));
    const left = C.W * (0.5 - (c.spread_gap ?? 0.36)), right = C.W * (0.5 + (c.spread_gap ?? 0.36));
    const adv = em * (c.line_height ?? 1.15);
    const top = cy - (cap + adv * (rows.length - 1)) / 2 + cap;
    rows.forEach((row, ri) => {
      const rk = Math.min(1, C.W * 0.9 / Math.max(1, row.reduce((a, t) => a + width(t, role, em, tr), 0) + em * 0.3 * (row.length - 1)));
      const rem = em * rk;
      const wsz = row.map(t => width(t, role, rem, tr));
      const xs = row.length === 1 ? [C.W / 2 - wsz[0] / 2] : row.map((_, j) => left + (right - left - wsz[j]) * j / (row.length - 1));
      row.forEach((t, j) => toks.push(tok({ text: t, role, em: rem, tr, color: c.color, x: xs[j], y: top + ri * adv, start: ch.s, end: ch.e, anim, shadow: sh })));
    });
  }
  return toks;
}

function engBuild(C, chunks) {
  const c = C.cfg, toks = [];
  const role = c.font, em = C.px(c.size), tr = c.tracking || 0, brole = c.big_font || role;
  const erole = c.emphasis_font, eem = C.px(c.emphasis_size), etr = c.emphasis_tracking || 0;
  const colors = c.emphasis_colors || [c.color];
  const smallK = c.small_scale ?? 0.86, bigK = c.big_scale ?? 1.5, autoBig = c.auto_big ?? true;
  const maxw = C.W * (c.block_max_width ?? 0.4);
  let ecount = 0;
  const styled = w => {
    const n = norm(w.w);
    if (w.emph) return { text: applyCase(w.w, c.case, w.proper), role: erole, em: eem, tr: etr, pitch: 0.68, kind: 'emph' };
    if (w.big || (autoBig && PROPER.has(n))) return { text: applyCase(w.w, c.case, w.proper), role: brole, em: em * bigK, tr, pitch: 0.9, kind: 'big' };
    const k = STOP.has(n) && n.length <= 3 ? smallK : 1;
    return { text: applyCase(w.w, c.case, w.proper), role, em: em * k, tr, pitch: 0.87, kind: 'base' };
  };
  const sp = width(' ', role, em) * 0.8;
  for (const ch of chunks) {
    const items = ch.words.map(w => [w, styled(w)]);
    let lines = [], cur = [], curw = 0;
    for (const [w, st] of items) {
      const ww = width(st.text, st.role, st.em, st.tr);
      if (cur.length && (st.kind === 'emph' || cur.at(-1)[1].kind === 'emph' || curw + sp + ww > maxw || cur.length >= (c.words_per_line ?? 3))) {
        lines.push(cur); cur = []; curw = 0;
      }
      cur.push([w, st]);
      curw += (cur.length > 1 ? sp : 0) + ww;
    }
    if (cur.length) lines.push(cur);
    lines = lines.slice(0, c.max_lines ?? 4);
    const pitches = lines.map(l => Math.max(...l.map(([, st]) => st.pitch * st.em)));
    const caps = lines.map(l => Math.max(...l.map(([, st]) => capPx(st.role, st.em))));
    const block = caps[0] + pitches.slice(1).reduce((a, b) => a + b, 0);
    const widths = lines.map(l => l.reduce((a, [, st]) => a + width(st.text, st.role, st.em, st.tr), 0) + sp * (l.length - 1));
    const side = C.side(ch.s), bw = Math.max(...widths);
    const x0 = side === 'left' ? C.W * (c.x_margin ?? 0.08) : C.W * (1 - (c.x_margin ?? 0.08)) - bw;
    let base = C.H * C.y(c.y) - block / 2 + caps[0];
    lines.forEach((l, li) => {
      if (li) base += pitches[li];
      let x = x0;
      for (const [w, st] of l) {
        let col = c.color, layer = 1;
        if (st.kind === 'emph') { col = colors[ecount % colors.length]; ecount++; layer = 0; }
        toks.push(tok({ text: st.text, role: st.role, em: st.em, tr: st.tr, color: col, x, y: base,
          start: Math.max(ch.s, w.s - 0.03), end: ch.e, anim: c.animation || 'cut', shadow: c.shadow, layer }));
        x += width(st.text, st.role, st.em, st.tr) + sp;
      }
    });
  }
  return toks;
}

const ENGINES = { phrase: engPhrase, stack: engStack, spread: engSpread, build: engBuild };

/**
 * Lays out captions. `words` are on the output timeline ({w, s, e, emph}); `cfg` is the style's
 * caption settings; `opt.side` ('left' | 'right' | fn(t)) is where the captions go for the stack and
 * build engines. Returns a Captions object with draw(ctx, t).
 */
export function layout(words, cfg, W, H, fps, opt = {}) {
  const k = Math.min(W, H) / 1080;
  // tall formats keep captions in the middle band; in landscape they sit a bit lower
  const yMap = v => (H >= W ? v : Math.min(0.78, v + 0.12));
  const C = {
    cfg, W, H, fps, k, px: v => v * k, y: yMap,
    side: t => {
      const s = typeof opt.side === 'function' ? opt.side(t) : (opt.side || cfg.side || 'left');
      return s === 'auto' ? 'left' : s;
    },
  };
  const ws = prepare(words, cfg);
  const toks = ENGINES[cfg.engine](C, chunk(ws, cfg)).sort((a, b) => a.layer - b.layer);
  return new Captions(toks, C);
}

// ------------------------------------------------------------------------------- drawing

const ANIMS = {
  fade: { ms: 200, fade: true },
  fade_rise: { rise: 'rise_px', fade: true },
  fade_blur: { blur0: 10, fade: true },
  rise_blur: { rise: 'rise_px_words', blur0: 4, fade: true },
  rise_blur_key: { rise: 'rise_px', blur0: 3, fade: true, ghosts: 4 },
  pop: { ms: 90 },
};

const hasSpacing = 'letterSpacing' in CanvasRenderingContext2D.prototype;
const rgba = (hex, a) => {
  const h = color(hex).slice(1);
  return `rgba(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)},${a})`;
};
const FAR = 20000;

export class Captions {
  constructor(toks, C) { this.toks = toks; this.C = C; }

  /** Draws every token visible at output time t. */
  draw(ctx, t) {
    const C = this.C;
    for (const tk of this.toks) {
      if (t < tk.start || t >= tk.end) continue;
      const spec = ANIMS[tk.anim];
      const base = 1 - tk.alpha / 255;
      if (!spec) { this.text(ctx, tk, tk.x, tk.y, base, 0, 1, true); continue; }
      const ms = spec.ms || C.cfg.anim_ms || 300;
      const frames = Math.max(2, Math.round(ms / 1000 * C.fps));
      const f = Math.floor((t - tk.start) * C.fps + 1e-6);
      if (f >= frames) { this.text(ctx, tk, tk.x, tk.y, base, 0, 1, true); continue; }
      const p = easeOut((f + 1) / frames);
      let rise = spec.rise ? C.px(C.cfg[spec.rise] || 0) : 0;
      if (tk.anim === 'rise_blur') rise = C.px(C.cfg.rise_px_words ?? (C.cfg.rise_px || 0) * 0.15);
      const op = spec.fade ? base * Math.min(1, p * 1.5) : base;
      const y = tk.y + rise * (1 - p);
      const blur = (spec.blur0 || 0) * C.k * (1 - p);
      if (tk.anim === 'pop') { this.text(ctx, tk, tk.x, tk.y, op, 0, 1 + 0.12 * (1 - p), true); continue; }
      if (spec.ghosts && p < 0.98) {
        const speed = rise * (easeOut(Math.min(1, (f + 2) / frames)) - easeOut((f + 1) / frames));
        for (let g = spec.ghosts; g >= 1; g--) {
          this.text(ctx, tk, tk.x, y + speed * g * 0.9 + 0.012 * C.H * g * (1 - p), op * 0.55 / g, (blur + 6 * C.k) * g, 1, false);
        }
      }
      this.text(ctx, tk, tk.x, y, op, blur, 1, true);
    }
  }

  text(ctx, tk, x, y, opacity, blur, scale, withShadow) {
    if (opacity <= 0.003) return;
    ctx.save();
    ctx.font = fontOf(tk.role, tk.em);
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    const trPx = tk.tr * tk.em;
    if (hasSpacing) ctx.letterSpacing = `${trPx}px`;
    const sx = tk.sx * scale, sy = tk.sy * scale;
    // scale about the token's centre-bottom so "pop" grows in place
    const w = width(tk.text, tk.role, tk.em, tk.tr, tk.sx);
    ctx.translate(x + w / 2, y);
    ctx.scale(sx, sy);
    const ox = -w / 2 / tk.sx;
    const fill = (dx, style) => {
      if (hasSpacing) { ctx.fillText(tk.text, ox + dx, 0); return; }
      let cx = ox + dx;
      for (const ch of tk.text) { ctx.fillText(ch, cx, 0); cx += ctx.measureText(ch).width + trPx; }
    };
    const sh = withShadow ? tk.shadow : null;
    if (sh) {
      // libass look: a soft dark outline (border = 0.9 x blur, then blurred), drawn as a shadow only
      const b = (sh.blur ?? 6) * this.C.k;
      ctx.shadowColor = rgba(sh.color || 'black', (1 - (sh.alpha ?? 150) / 255) * opacity);
      ctx.shadowBlur = 2 * b;
      ctx.shadowOffsetX = -FAR * sx;
      ctx.fillStyle = '#000';
      ctx.strokeStyle = '#000';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 2 * b * 0.9 / Math.max(sx, sy);
      if (hasSpacing) ctx.strokeText(tk.text, ox + FAR, 0);
      fill(FAR);
      ctx.shadowColor = 'transparent';
      ctx.shadowOffsetX = 0;
    }
    if (blur > 0.2) {
      ctx.shadowColor = rgba(tk.color, opacity);
      ctx.shadowBlur = 2 * blur;
      ctx.shadowOffsetX = -FAR * sx;
      ctx.fillStyle = '#000';
      fill(FAR);
    } else {
      ctx.globalAlpha = opacity;
      ctx.fillStyle = color(tk.color);
      fill(0);
    }
    ctx.restore();
  }
}

/** SubRip text of the captions' words, one cue per chunk (for people who edit elsewhere). */
export function toSRT(words, cfg) {
  const ts = t => {
    const ms = Math.max(0, Math.round(t * 1000));
    const p = (n, l = 2) => String(n).padStart(l, '0');
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
  };
  return chunk(prepare(words, { ...cfg, strip_punct: false }), { ...cfg, engine: 'phrase', max_words: 8, max_chars_line: 42 })
    .map((c, i) => `${i + 1}\n${ts(c.s)} --> ${ts(c.e)}\n${c.words.map(w => w.w).join(' ')}\n`).join('\n');
}
