// The pop-up over a step while the video is still being analysed, in two cases (env.waiting()):
//   'who'  over who's who, from the upload until the voices are found and it is known which way
//          the video is cut (S.mode): the question needs them
//   'cut'  on the language fallback, over the review until its cut is ready (the cut is only right
//          once every piece's language is known)
// Instead of a status line the step waits behind this card: one segment per stage of the work, in
// order, each filling with its own progress, and how ready the whole is. The page underneath can't
// be scrolled or used until it is done; then the card fades away by itself.
//
// The stages and how each one's progress is read from the page's state (app.js):
//   'who':
//   audio   reading the audio: status keys 'ffmpeg' and 'audio'; done when S.heard
//   speech  finding the speech, the pieces ('speech'); done when S.prepared. Its job may not report
//           until its end: it creeps forward meanwhile
//   voice   telling the voices apart ('voice'); done when S.voP has settled
//   ready   the way the video is cut is known (S.mode): only ever full, at the end
//   'cut':
//   model   getting the speech model ready: S.dl (download), S.modelReady; only when the model
//           wasn't ready yet when the card first opened
//   lid     telling the languages apart ('lid'); done when S.cal (two languages or more)
//   cut     placing the cuts ('edges'); done when the cut is ready (env.finished()). The transcript
//           of the kept language comes after it, for the timeline's words only: the card doesn't
//           wait for it
// A stage that only reports at its end (the model starting up, the speech) creeps forward with the
// time it usually takes, short of its end, so the bar keeps moving. Nothing on screen ever goes back
// while the same analysis runs; a new one (other languages, another kept language, another video)
// starts its own count. Status keys it doesn't know are left out.

/** The stage each status key reports on. */
export const STAGE_OF = { ffmpeg: 'audio', audio: 'audio', speech: 'speech', model: 'model', modelInit: 'model', voice: 'voice', lid: 'lid', edges: 'cut' };

/** How far along a stage is, between reports: x is the time spent over the time it usually takes.
 *  Steady up to 80%, then slower and slower, never past 95%. */
export const creep = x => (x <= 0 ? 0 : x < 0.8 ? x : 0.8 + 0.15 * (1 - Math.exp(-(x - 0.8) / 0.5)));

/** A new count for one wait (`kind`, 'who' or 'cut'): which stages it has, and how long each usually
 *  takes (seconds, for a video of D seconds), which is its share of the bar and of the percentage. */
export function plan(S, kind = 'cut', { phone = false, mb = 80 } = {}) {
  const D = S.src?.duration || S.duration || 60;
  const multi = (S.langs?.length || 0) > 1;
  // the speech model is needed only to tell the languages apart
  const model = kind === 'cut' && multi && !S.modelReady;
  const w = {
    audio: 2 + 0.06 * D,
    speech: 1.5 + 0.02 * D,
    voice: 2 + 0.3 * D,
    ready: 1,
    // a download at about 3 MB/s, or only the start-up of a model the browser has kept
    model: model ? ((S.dl ?? 0) < 1 ? mb / 3 : 5) : 0,
    lid: 2 + (phone ? 0.22 : 0.5) * D,
    // the edges, placed on the pieces the voices and languages left (instant)
    cut: 1,
  };
  const ids = kind === 'who' ? ['audio', 'speech', 'voice', 'ready'] : [...(model ? ['model'] : []), ...(multi ? ['lid'] : []), 'cut'];
  return { kind, key: runKey(S), ids, w, hi: {}, k: {}, shown: 0, dlAt: 0, speechAt: 0, voiceAt: 0, vp: null, vpDone: false };
}

/** What makes an analysis the same one: the video (S.run counts the videos loaded, the same file
 *  loaded again included), its languages and the one kept. */
export const runKey = S => [S.run, S.file?.name, S.file?.size, (S.langs || []).join(), S.keep].join('|');

/** Each stage's progress (0-1, never less than before in this count) and the whole's. `done`:
 *  what the wait is for is there (the way the video is cut is known, or the cut is ready). */
export function measure(S, P, now, done = false) {
  // the latest progress of each status key, as it comes
  if (S.stKey && typeof S.stF === 'number' && isFinite(S.stF)) P.k[S.stKey] = Math.max(P.k[S.stKey] ?? 0, Math.min(1, S.stF));
  const k = P.k, f = {};

  f.audio = S.heard || S.prepared ? 1 : Math.min(0.97, Math.max(0.15 * (k.ffmpeg || 0), k.audio != null ? 0.15 + 0.8 * k.audio : 0));
  if (S.prepared) f.speech = 1;
  else if (S.heard) { P.speechAt ||= now; f.speech = Math.max(0.97 * (k.speech || 0), creep((now - P.speechAt) / (1000 * P.w.speech))); }
  else f.speech = 0;

  if (S.modelReady) f.model = 1;
  else if (S.dl != null && S.dl < 1) f.model = 0.85 * S.dl;
  else if (S.dl != null) { P.dlAt ||= now; f.model = 0.85 + 0.14 * creep((now - P.dlAt) / 5000) / 0.95; }
  else f.model = 0;

  // (the voice model's download and start-up report nothing: the stage creeps meanwhile)
  if (P.vpDone || S.mode) f.voice = 1;
  else if (S.prepared) { P.voiceAt ||= now; f.voice = Math.max(0.97 * (k.voice || 0), 0.2 * creep((now - P.voiceAt) / (1000 * P.w.voice))); }
  else f.voice = 0;
  f.ready = done ? 1 : 0;
  f.lid = S.cal ? 1 : 0.98 * (k.lid || 0);

  f.cut = done ? 1 : 0.99 * (k.edges || 0);

  let sum = 0, got = 0;
  for (const id of P.ids) {
    P.hi[id] = Math.max(P.hi[id] || 0, Math.min(1, f[id] || 0));
    sum += P.w[id];
    got += P.w[id] * P.hi[id];
  }
  P.shown = Math.max(P.shown, sum ? got / sum : 0);
  const cur = P.ids.findIndex(id => P.hi[id] < 1);
  return { cur: cur < 0 ? P.ids.length - 1 : cur, all: P.shown };
}

/**
 * The pop-up itself. env: S, t (texts), phone, mb() (the speech model's download size), waiting()
 * (what the step shown waits for: 'who', 'cut' or null), finished(kind) (what a wait of that kind
 * was for is there), error() (the text of the error on the page, '' if none), back() (one screen
 * back), done(kind) (called once the card has gone).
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
    const kind = P?.kind;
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
        // a new analysis, even of the same video and languages, starts its own count
        P = null;
        env.done?.(kind);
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
    const want = env.waiting();
    // a count of an analysis that isn't this one any more goes, even away from the step (other
    // languages there and back again start their own)
    if (P && (P.key !== runKey(S) || (want && P.kind !== want))) P = null;
    if (want && !P) {
      P = plan(S, want, { phone: env.phone, mb: env.mb() });
      segs = []; stageTxt = '';
      // the card's title and line say what it waits for
      const who = want === 'who';
      $('pmTitle').dataset.t = who ? 'pm.whoTitle' : 'pm.title';
      $('pmLede').dataset.t = who ? 'pm.whoLede' : 'pm.lede';
    }
    if (!want) {
      if (mode === 'open') { if (P && env.finished(P.kind)) finish(); else shut(); }
      return;
    }
    if (mode !== 'open') open();
    $('pmTitle').textContent = env.t($('pmTitle').dataset.t);
    $('pmLede').textContent = env.t($('pmLede').dataset.t);
    // the voices promise settles without a status of its own
    if (S.voP && P.vp !== S.voP) {
      const vp = P.vp = S.voP, mine = P;
      P.vpDone = false;
      vp.finally(() => { if (mine.vp === vp) { mine.vpDone = true; update(); } });
    }
    const now = performance.now();
    // an error on the page shows here too (the card would hide it), and the bar stops where it was
    const err = env.error();
    if (!err || P.cur == null) Object.assign(P, measure(S, P, now, env.finished(P.kind)));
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
