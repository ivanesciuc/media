// The pop-up over the review step while the video is still being analysed. The review needs the
// whole analysis (the cut is only right once the kept language has been listened to), so instead
// of a status line the step waits behind this card: one segment per stage of the work, in order,
// each filling with its own progress, and how ready the whole is. The page underneath can't be
// scrolled or used until it is done; then the card fades away by itself.
//
// The stages and how each one's progress is read from the page's state (app.js):
//   audio   reading the audio: status keys 'ffmpeg' and 'audio'; done when S.prepared
//   model   getting the speech model ready: S.dl (download), S.modelReady; only when the model
//           wasn't ready yet when the card first opened
//   voice   finding the voices ('voice'); done when S.voP has settled (two languages or more)
//   lid     telling the languages apart ('lid'); done when S.cal (two languages or more)
//   cut     placing the cuts: 'edges' (f 0-1) and the transcript of the kept language ('asr',
//           windows S.asrK of S.asrN) both fill it; done when the cut is ready (env.ready())
// A stage that only reports at its end (a transcript window, the model starting up) creeps
// forward with the time it usually takes, short of its end, so the bar keeps moving. Nothing on
// screen ever goes back while the same analysis runs; a new one (other languages, another kept
// language, another video) starts its own count. Status keys it doesn't know are left out.

/** The stage each status key reports on. */
export const STAGE_OF = { ffmpeg: 'audio', audio: 'audio', model: 'model', modelInit: 'model', voice: 'voice', lid: 'lid', edges: 'cut', asr: 'cut', check: 'cut' };

/** How far along a stage is, between reports: x is the time spent over the time it usually takes.
 *  Steady up to 80%, then slower and slower, never past 95%. */
export const creep = x => (x <= 0 ? 0 : x < 0.8 ? x : 0.8 + 0.15 * (1 - Math.exp(-(x - 0.8) / 0.5)));

/** The seconds of speech in each transcript window the kept stretches make (asr-core.js
 *  packWindows: up to 28 s each, with 0.3 s between the parts), so the listening stage has steps
 *  before the first one is done, and a short last window counts for less. */
export function winLens(blocks, maxLen = 28, gap = 0.3) {
  const out = [];
  let len = 0, has = false;
  for (const b of blocks || []) {
    const parts = [];
    let s = b.s;
    while (b.e - s > maxLen) { parts.push(maxLen); s += maxLen; }
    parts.push(b.e - s);
    for (const l of parts) {
      if (has && len + l > maxLen) { out.push(len); len = 0; has = false; }
      has = true;
      len += l + gap;
    }
  }
  if (has) out.push(len);
  return out;
}
export const winCount = (blocks, maxLen, gap) => winLens(blocks, maxLen, gap).length;

/** What a window costs, in full windows: every window pays for one 30 s pass of the encoder, and the
 *  words it holds cost the rest. */
const winCost = len => 0.35 + 0.65 * Math.min(1, Math.max(0, len) / 28);

/** A new count for one analysis: which stages it has, and how long each usually takes (seconds,
 *  for a video of D seconds), which is its share of the bar and of the percentage. */
export function plan(S, { phone = false, mb = 80 } = {}) {
  const D = S.src?.duration || S.duration || 60;
  const multi = (S.langs?.length || 0) > 1;
  const model = !S.modelReady;
  const share = Math.max(0.15, Math.min(1, S.cal?.time?.[S.keep] ?? (multi ? 0.5 : 1)));
  const w = {
    audio: 2 + 0.06 * D,
    // a download at about 3 MB/s, or only the start-up of a model the browser has kept
    model: model ? ((S.dl ?? 0) < 1 ? mb / 3 : 5) : 0,
    voice: 2 + 0.15 * D,
    lid: 2 + (phone ? 0.22 : 0.5) * D,
    // the transcript of the kept language, and the edges placed on it
    cut: 4 + (phone ? 1.1 : 1.3) * D * share,
  };
  const ids = ['audio', ...(model ? ['model'] : []), ...(multi ? ['voice', 'lid'] : []), 'cut'];
  return { key: runKey(S), ids, w, hi: {}, k: {}, shown: 0, durs: [], asrK: null, kAt: 0, dlAt: 0, chkAt: 0, vp: null, vpDone: false, from: {}, speed: null };
}

/** What makes an analysis the same one. */
export const runKey = S => [S.file?.name, S.file?.size, S.src?.duration, (S.langs || []).join(), S.keep].join('|');

/** Each stage's progress (0-1, never less than before in this count) and the whole's. `done`:
 *  the cut is ready. */
export function measure(S, P, now, done = false) {
  // the latest progress of each status key, as it comes
  if (S.stKey && typeof S.stF === 'number' && isFinite(S.stF)) P.k[S.stKey] = Math.max(P.k[S.stKey] ?? 0, Math.min(1, S.stF));
  const k = P.k, f = {};
  const asrOn = !!(S.cal && S.tjob && S.wordsLang === S.keep);
  const asrEnd = S.asrDone || (S.asrN > 0 && S.asrK >= S.asrN);

  f.audio = S.prepared ? 1 : Math.min(0.97, Math.max(0.15 * (k.ffmpeg || 0), k.audio != null ? 0.15 + 0.8 * k.audio : 0));

  if (S.modelReady) f.model = 1;
  else if (S.dl != null && S.dl < 1) f.model = 0.85 * S.dl;
  else if (S.dl != null) { P.dlAt ||= now; f.model = 0.85 + 0.14 * creep((now - P.dlAt) / 5000) / 0.95; }
  else f.model = 0;

  f.voice = P.vpDone || S.cal ? 1 : 0.97 * (k.voice || 0);
  f.lid = S.cal ? 1 : 0.98 * (k.lid || 0);

  // the transcript: its windows take 96% of the stage, what comes after them the rest
  let a = 0;
  if (asrEnd) { P.chkAt ||= now; a = 0.96 + 0.03 * creep((now - P.chkAt) / 2500) / 0.95; }
  else if (asrOn) {
    const lens = winLens(S.tblocks);
    const n = Math.max(1, S.asrN || lens.length);
    // each window's cost; all alike when the page's count and the worker's differ
    const cost = lens.length === n ? lens.map(winCost) : Array(n).fill(1);
    const upTo = i => cost.slice(0, i).reduce((x, y) => x + y, 0), all = upTo(n);
    const doneW = Math.min(S.asrK || 0, n);
    // the time a full window takes: the ones done so far, else what the stage usually takes
    if (P.asrK !== S.asrK) {
      if (P.asrK != null && S.asrK > P.asrK) P.durs.push([now - P.kAt, upTo(S.asrK) - upTo(P.asrK)]);
      P.asrK = S.asrK; P.kAt = now;
    }
    const spent = P.durs.reduce((x, d) => x + d[0], 0), did = P.durs.reduce((x, d) => x + d[1], 0);
    // before the first window is timed, as fast as this device told the languages apart (the same
    // model), against what that usually takes
    const per = did > 0 ? spent / did : ((P.w.cut * 1000) / all) * (P.speed ?? 1);
    const cur = doneW < n ? cost[doneW] : 0;
    a = 0.96 * (upTo(doneW) + cur * creep((now - P.kAt) / (per * cur || 1))) / all;
  }
  f.cut = done ? 1 : Math.min(0.99, Math.max(a, 0.99 * (k.edges || 0), 0.99 * (k.check || 0)));

  let sum = 0, got = 0;
  for (const id of P.ids) {
    P.hi[id] = Math.max(P.hi[id] || 0, Math.min(1, f[id] || 0));
    sum += P.w[id];
    got += P.w[id] * P.hi[id];
  }
  P.shown = Math.max(P.shown, sum ? got / sum : 0);
  // how long telling the languages apart took here, when it was seen from its start to its end.
  // The transcript's windows don't slow down as much as that step on a slow device (measured: 1.7
  // times the usual where the languages took 3.5), so it counts half (as a ratio: its root)
  if (P.hi.lid > 0 && P.hi.lid < 0.1) P.from.lid ??= now;
  if (P.hi.lid >= 1 && P.from.lid != null && P.speed == null) P.speed = Math.sqrt(Math.max(0.25, Math.min(4, (now - P.from.lid) / (P.w.lid * 1000))));
  const cur = P.ids.findIndex(id => P.hi[id] < 1);
  return { cur: cur < 0 ? P.ids.length - 1 : cur, all: P.shown };
}

/**
 * The pop-up itself. env: S, t (texts), phone, mb() (the model's download size), ready() (the
 * cut is ready: the analysis is done), error() (the text of the error on the page, '' if none),
 * back() (to the languages step), done() (called once the card has gone).
 */
export function createProgress(env) {
  const { S } = env;
  const $ = id => document.getElementById(id);
  const box = $('pmodal'), card = box.querySelector('.pm-card'), bar = $('pmBar');
  const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  let P = null, mode = 'closed', timer = 0, closing = 0, segs = [], stageTxt = '', noteUntil = 0;

  $('pmBack').addEventListener('click', () => env.back());
  // touches on the dimmed page must not scroll it (iOS can scroll past overflow: hidden)
  box.addEventListener('touchmove', e => { if (!e.target.closest('.pm-card')) e.preventDefault(); }, { passive: false });

  /** The page under the card: not scrollable, not usable. The header (the brand, the page's
   *  language) stays usable. */
  function lock(on) {
    document.documentElement.classList.toggle('locked', on);
    for (const n of document.querySelectorAll('main, .rail, .foot, #stepnav')) n.inert = on;
  }

  function open() {
    clearTimeout(closing);
    mode = 'open';
    box.hidden = false;
    box.classList.remove('closing', 'done');
    window.scrollTo({ top: 0, behavior: 'instant' });
    lock(true);
    clearInterval(timer);
    timer = setInterval(update, 250);
    card.focus({ preventScroll: true });
  }

  function shut() {
    clearInterval(timer); clearTimeout(closing);
    mode = 'closed';
    box.hidden = true;
    box.classList.remove('closing', 'done');
    lock(false);
  }

  /** The analysis is done: the card shows it full for a moment, fades, and the review is free. */
  function finish() {
    mode = 'closing';
    clearInterval(timer);
    for (const id of P?.ids || []) P.hi[id] = 1;
    if (P) P.shown = 1;
    draw(P ? P.ids.length - 1 : 0, 1);
    box.classList.add('done');
    const fade = reduced() ? 0 : 320;
    closing = setTimeout(() => {
      box.classList.add('closing');
      closing = setTimeout(() => {
        shut();
        env.done?.();
        document.getElementById('reviewQ')?.focus({ preventScroll: true });
      }, fade);
    }, reduced() ? 150 : 550);
  }

  function draw(cur, all) {
    const ids = P.ids;
    if (segs.length !== ids.length || segs.ids !== ids) {
      segs = ids.map(id => {
        const s = document.createElement('span');
        s.className = 'pm-seg';
        s.style.flexGrow = String(P.w[id]);
        s.append(document.createElement('i'));
        return s;
      });
      segs.ids = ids;
      bar.replaceChildren(...segs);
    }
    ids.forEach((id, i) => {
      const s = segs[i], v = P.hi[id] || 0;
      s.classList.toggle('full', v >= 1);
      s.classList.toggle('now', i === cur && v < 1);
      s.firstChild.style.width = `${(v * 100).toFixed(1)}%`;
    });
    const p = Math.floor(all * 100 + 1e-6);
    $('pmPct').textContent = `${p}%`;
    bar.setAttribute('aria-valuenow', String(p));
    const name = env.t('stage.' + ids[cur]);
    const head = env.t('pm.stageK', { i: cur + 1, n: ids.length });
    bar.setAttribute('aria-valuetext', `${p}% · ${head} · ${name}`);
    // the live region is only rewritten when the stage changes, so a screen reader says each once
    const txt = `${head} · ${name}`;
    if (txt !== stageTxt) {
      stageTxt = txt;
      $('pmStage').replaceChildren(Object.assign(document.createElement('small'), { textContent: head }), name);
    }
  }

  /** Called whenever the state may have changed (and four times a second while open). */
  function update() {
    const want = S.step === 2 && !!S.keep && !env.ready();
    if (want && (!P || P.key !== runKey(S))) { P = plan(S, { phone: env.phone, mb: env.mb() }); segs = []; stageTxt = ''; }
    if (!want) {
      if (mode === 'open') { if (S.step === 2 && env.ready()) finish(); else shut(); }
      return;
    }
    if (mode !== 'open') open();
    // the voices promise settles without a status of its own
    if (S.voP && P.vp !== S.voP) {
      const vp = P.vp = S.voP, mine = P;
      P.vpDone = false;
      vp.finally(() => { if (mine.vp === vp) { mine.vpDone = true; update(); } });
    }
    const now = performance.now();
    // an error on the page shows here too (the card would hide it), and the bar stops where it was
    const err = env.error();
    if (!err || P.cur == null) Object.assign(P, measure(S, P, now, env.ready()));
    draw(P.cur, P.all);
    // a speech worker that stopped and is taking over again
    if (S.stKey === 'retry') noteUntil = now + 5000;
    const note = $('pmNote');
    note.hidden = !!err || now > noteUntil;
    if (!note.hidden) note.textContent = env.t('st.retry');
    $('pmErr').hidden = !err;
    $('pmErr').textContent = err;
    card.classList.toggle('failed', !!err);
    $('pmPhone').hidden = !env.phone || !!err;
  }

  return { update, isOpen: () => mode !== 'closed' };
}
