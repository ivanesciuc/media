// Page controller: upload -> who's who -> review -> export.
// The analysis starts as soon as a video is in: its audio, split into pieces where there is speech,
// then who speaks when (voices.js: a piece where the voice changes is split there, and each voice's
// reach across every hand-off is traced), and then which voice is the preacher's and which the
// interpreter's (findRoles, from the rhythm of their turns). While that runs, the second step
// waits behind a pop-up with its progress (progress.js). Then it asks one thing: "is this the
// preacher's voice?", with a few seconds of each voice to listen to. "Yes" keeps the guess, "no"
// swaps the two; either way the cut follows at once: every piece of the interpreter's voice goes,
// everything else stays (the preacher in any language, a third voice, a piece with no clear voice),
// and each edge moves outwards as far as the kept voice reaches (placeEdges). No speech model is
// needed on this path.
// When the voices can't be told apart well enough (or their job fails), the second step falls
// back to the cut by language: which languages the video has, then which one stays; Whisper finds
// the language of each piece (a clear voice decides it too), and the kept language is transcribed
// afterwards, window by window, for the words on the timeline only. Only this path loads Whisper.
// The review step shows the cut on a timeline of the whole video (editor.js): the original video
// darkens where the cut leaves it out, the edges of what stays can be dragged, each piece's label
// (who speaks, or its language) keeps or cuts it, and a preview of the result plays below; the
// user's edits sit on top of the automatic cut; the preview sounds as the final video will (the
// voice cleaned up, the joins faded, the level at -14 LUFS). The output is the video without the
// interpreter (or cut down to one language), in the shape and size it was recorded in (at most
// 1080 on its short side), with the voice cleaned up; it is made by itself on the last step, and
// downloaded by itself once made, and made again whenever the cut changes. A bar at the bottom (and the
// browser's own back and forward) moves between the steps without losing anything. The earlier
// word-by-word review of the text is kept for later behind ?review=words (docs/word-review.md),
// on the language path only.
import { pickLang, makeT } from './i18n.js';
import { FORMATS, outputSize } from './formats.js';
import { calibrate, bridge, buildBlocks, placeEdges, applyEdits, quietEdges, timeline, weakGroups } from './analyze.js';
import { voiceLangs, findRoles, voiceSample, personKeep, isInterp, V } from './voices.js';
import { createEditor, pauseHidden } from './editor.js';
import { ffmpegLoad, ffmpegFree, audio16k, masterAudio, previewAudio } from './ffmpeg.js';
import { energies, loudness, undoVoice } from './level.js';
import { openVideo, render, outFps, canEncode, tidyOutputs, dropOutput } from './render.js';
import { createProgress, STAGE_OF } from './progress.js';

const $ = s => document.querySelector(s);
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
const mmss = t => { t = Math.max(0, t); const m = Math.floor(t / 60), s = t - m * 60; return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`; };
const human = s => (s >= 90 ? `${Math.round(s / 60)} min` : `${Math.max(1, Math.round(s))} s`);
const pct = f => `${Math.round(Math.min(1, Math.max(0, f)) * 100)}%`;
const MB = { webgpu: 322, wasm: 249, phone: 78 }; // the speech model's download, in MB (the language path only)
const LANGS = ['pt', 'en', 'es'];
const WEAK = 0.4; // words Whisper gave less probability than this are doubtful (?review=words)
// The review asks nothing: the cut is decided, and the user moves its edges if they want to.
// 'words' (?review=words) is the full word
// review, every doubtful word with Whisper's other reading and a field to type the right one; it is
// kept for when the words themselves matter again (captions). See docs/word-review.md.
const WORDS = new URLSearchParams(location.search).get('review') === 'words';

const S = {
  ui: pickLang(), step: 0, max: 0, device: 'wasm',
  file: null, src: null, url: null, fps: 30, clip: null,
  pieces: null, db: null, duration: 0, heard: false, prepared: false, voP: null, vo: null, voices: null,
  // the way the video is cut: 'person' (the interpreter's voice goes) or 'lang' (the language
  // fallback); null while the voices are still being found. roles: findRoles()'s, with main and
  // interp swapped when the user said so
  mode: null, roles: null,
  spoken: [], langs: null, probs: null, cal: null,
  keep: null, words: [], wordsLang: null, asrDone: false, asrN: 0, asrK: 0,
  langDec: {}, fixes: {}, doubts: [], ops: [], f16: false,
  threads: 0, audioKept: null, audioCopy: null, // speech worker threads (0: ONNX Runtime's choice); the audio copy
  voice: true, out: null, // out: the video made, {sig, url, name, file}
  kw: null, kwRaw: null, // the preview copy's loudness, every 10 ms (level.js): as it is, and with the clean-up undone
};
let t = makeT(S.ui);

// ------------------------------------------------------------------------------- speech worker

// Phones and tablets: a browser tab there gets about 2 GB. So the smaller model on the CPU, the
// speech worker restarted between parts of the work (ONNX Runtime's memory never shrinks while a
// worker lives) and put away, with ffmpeg, before the video is made.
const PHONE = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const SIZE = PHONE ? 'base' : 'small', DEVICE = PHONE ? 'wasm' : 'auto';
const LID_BATCH = 120; // pieces per worker on phones

let worker = null, hello = null, parked = null, waking = null;
const waits = [];
// What a worker says when it can't go on but a new one may: it couldn't get its memory (on iOS this
// happens when the worker before it hasn't given its memory back yet) or a download failed. Such a
// job is tried again in a new worker (retrying), so these errors are not shown when they come.
const RETRY_ERR = /out of memory|RangeError|no available backend|could not allocate|memory access out of bounds|load failed|failed to fetch|network ?error/i;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function onWorkerMsg({ data: m }) {
  // a restarted worker reads the model back from the browser's cache: that is no download
  if (m.type === 'download') { if (!S.modelReady) { S.dl = m.total ? m.loaded / m.total : 0; status(S.stKey, S.stF); } }
  else if (m.type === 'model') { S.device = m.device; S.dl = 1; S.modelReady = true; status(S.stKey, S.stF); }
  // (the speech stage of a video that was replaced says nothing)
  else if (m.type === 'progress') { if (m.id == null || m.id === S.pieceJob) status(m.stage, m.f); }
  else if (m.type === 'words') onWords(m);
  else if (m.type === 'probs') onProbs(m);
  else if (m.type === 'alts') onAlts(m);
  // the voices can only help: their failures are left out, not shown
  // and so can the transcript (it only puts the words on the timeline)
  else if (m.type === 'error' && !RETRY_ERR.test(m.message || '') && m.req !== 'voice' && m.req !== 'transcribe') fail(new Error(m.message), m.req);
  for (let i = waits.length - 1; i >= 0; i--) {
    const w = waits[i];
    const mine = w.id != null ? w.id === m.id : w.req === m.req;
    if ((m.type === 'error' || m.type === 'cancelled') && mine) {
      w.rej(Object.assign(new Error(m.message || m.type), { code: m.type === 'cancelled' ? 'cancelled' : 'worker-error' }));
      waits.splice(i, 1);
    } else if (w.type === m.type && (w.id == null || w.id === m.id)) { w.res(m); waits.splice(i, 1); }
  }
}
// The worker itself stopped (a script that didn't load, or a crash). It is let go: what was waiting
// for it fails with code 'worker', and the next request starts a new worker, which gets the audio
// from the copy on disk (keepAudio). The job that was running is tried again (retrying).
function onWorkerErr(e) {
  e.preventDefault?.();
  if (e.target && e.target !== worker) return; // one that was closed already
  const at = e.filename ? ` (${String(e.filename).split('/').pop().split('?')[0]}:${e.lineno})` : '';
  const err = Object.assign(new Error((e.message || 'the speech worker stopped') + at), { code: 'worker' });
  console.warn('speech worker stopped', err.message);
  try { worker?.terminate(); } catch (x) { /* already gone */ }
  worker = null; hello = null; waking = null;
  parked = { lost: true };
  waits.splice(0).forEach(w => w.rej(err));
}
// The page's files load as ?v=<release> (see index.html), and the worker's with the same release.
// Under an earlier service worker they could also be under v/<release>/: a worker always starts from
// the plain address, which works with or without the service worker.
const RELEASE = new URL(import.meta.url).searchParams.get('v') || '';
const plainURL = u => new URL(String(u).replace(/\/v\/[\w.-]+\//, '/'));
function spawn() {
  worker = new Worker(plainURL(new URL('./worker.js' + (RELEASE ? '?v=' + RELEASE : ''), import.meta.url)), { type: 'module' });
  worker.onmessage = onWorkerMsg;
  worker.onerror = onWorkerErr;
  // messages sent before the worker says hello would be lost
  hello = new Promise((res, rej) => waits.push({ type: 'hello', req: 'hello', res, rej }));
  hello.catch(() => {}); // a worker that stops before hello: whoever waits for it is told
}
/** The worker, ready for messages: started again, with the audio it had, if it was put away (or
 *  from the copy on disk, if it stopped). */
function awake() {
  if (worker && !parked) return hello;
  if (waking) return waking;
  const w = waking = (async () => {
    await null; // the rest runs after `w` is set
    try {
      if (!worker) spawn();
      await hello;
      if (S.threads) worker.postMessage({ type: 'threads', n: S.threads });
      if (parked) {
        const p = parked;
        parked = null;
        const audio = p.audio || (p.lost && S.prepared ? await keptAudio() : null);
        const seg = p.seg || (S.pieces ? { db: S.db, pieces: S.pieces } : null);
        if (audio) worker.postMessage({ type: 'restore', audio, seg }, [audio.buffer]);
      }
    } finally {
      if (waking === w) waking = null;
    }
  })();
  return w;
}
const send = async (msg, transfer) => { await awake(); worker.postMessage(msg, transfer || []); };
const ask = (msg, until, transfer) => new Promise((res, rej) => {
  waits.push({ type: until, id: msg.id, req: msg.type, res, rej });
  send(msg, transfer).catch(rej);
});
const cancel = id => { if (id && worker) worker.postMessage({ type: 'cancel', id }); };
/** Closes the worker, keeping its audio on the page, so all the memory it held is freed. */
async function park() {
  // a worker on its way is let in first, then put away
  if (waking) await waking.catch(() => {});
  if (!worker || parked) return;
  await awake();
  const g = await ask({ type: 'give' }, 'given');
  worker?.terminate();
  worker = null;
  parked = { audio: g.audio, seg: g.seg };
}
/** A fresh worker for the next part of the work (phones only). The short pause gives iOS a moment
 *  to take back the memory of the worker before. */
async function fresh(still) {
  if (!PHONE) return;
  await park();
  await sleep(250);
  // a job let go meanwhile (the video is being made) doesn't start a worker it won't use
  if (still && !still()) return;
  await awake();
}
/** A job that stopped because its worker did (or couldn't get its memory, or a download failed) is
 *  tried again in a new worker, up to three times, after a longer pause each time; on a phone the
 *  last two tries use one thread (slower, but much less memory). Only the last failure is shown.
 *  `again()` says whether a new try still makes sense (the job is still the current one, and
 *  nothing of it has been used yet). */
const retryable = e => e?.code === 'worker' || (e?.code === 'worker-error' && RETRY_ERR.test(e.message || ''));
async function retrying(where, job, again) {
  for (let n = 1; ; n++) {
    try {
      return await job(n);
    } catch (e) {
      if (!retryable(e)) throw e;
      if (n > 3 || !again()) { if (again() && where !== 'transcribe') fail(e, where); throw e; }
      console.warn(`speech worker: ${e.message} (${where}), try ${n + 1} of 4`);
      const was = [S.stKey, S.stF];
      // (the transcript after the cut is quiet: the cut doesn't wait for it)
      const say = where !== 'transcribe' || WORDS;
      if (say) status('retry');
      if (PHONE && n >= 2) S.threads = 1;
      // a worker that still answers gives its audio back; one that stopped is gone already
      try { await park(); } catch (x) { try { worker?.terminate(); } catch (y) { /* gone */ } worker = null; parked = { lost: true }; }
      await sleep(1500 * n);
      if (!again()) throw e;
      if (say) status(...was);
    }
  }
}

// A copy of the 16 kHz audio, on disk (Cache Storage), so that a new worker can take over if one
// stops. Where Cache Storage fails, a computer keeps it in memory; a phone goes without (memory is
// what it is short of), and a worker that stops there can't be replaced.
const AUDIO_COPY = 'media-audio';
// Wait for it before the samples are moved to the worker: Safari reads them only as it writes.
function keepAudio(a16) {
  S.audioCopy = null;
  const before = S.audioKept; // the earlier copy's removal (see the end of this file)
  return S.audioKept = (async () => {
    await before;
    try { await (await caches.open(AUDIO_COPY)).put('audio16k', new Response(a16)); }
    catch (e) {
      console.warn('audio copy', e);
      if (!PHONE) S.audioCopy = a16.slice();
    }
  })();
}
async function keptAudio() {
  await S.audioKept;
  if (S.audioCopy) return S.audioCopy.slice();
  const r = self.caches ? await (await caches.open(AUDIO_COPY)).match('audio16k').catch(() => null) : null;
  const a = r && new Float32Array(await r.arrayBuffer());
  if (!a || a.length !== Math.round(S.duration * 16000)) throw new Error('the copy of the audio is gone');
  return a;
}
let jobs = 0;

// The screen stays on while the work runs: a phone that locks, or a tab left in the background,
// pauses the page (and iOS may close it).
const busyWith = new Set();
let lock = null;
async function stayAwake(why, on) {
  if (on) busyWith.add(why); else busyWith.delete(why);
  try {
    if (busyWith.size && !lock && document.visibilityState === 'visible' && navigator.wakeLock) {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => { lock = null; });
    } else if (!busyWith.size && lock) {
      const l = lock;
      lock = null;
      await l.release();
    }
  } catch (e) { /* not allowed here (low battery mode, an old browser): the work goes on anyway */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && busyWith.size) stayAwake([...busyWith][0], true); });

// ------------------------------------------------------------------------------- texts

function applyTexts() {
  document.documentElement.lang = { pt: 'pt-BR', en: 'en', es: 'es' }[S.ui];
  document.querySelectorAll('[data-t]').forEach(e => { e.textContent = t(e.dataset.t); });
  document.querySelectorAll('[data-ta]').forEach(e => { e.setAttribute('aria-label', t(e.dataset.ta)); e.title = t(e.dataset.ta); });
  document.querySelectorAll('.ui-lang button').forEach(b => b.classList.toggle('on', b.dataset.ui === S.ui));
  $('#notes').replaceChildren(...t('notes').map(n => el('li', {}, n)));
  $('#modeHint').textContent = t('modeHint', { mb: MB[PHONE ? 'phone' : S.f16 ? 'webgpu' : 'wasm'] });
  setReviewTexts();
  $('#stepnav').setAttribute('aria-label', t('stepsL'));
  $('#rail').setAttribute('aria-label', t('stepsL'));
  rail();
  closePop();
  if (S.step >= 1) renderStep1();
  if (S.step === 2) { renderLive(); editor?.show(); }
  if (S.step === 3) renderSummary();
  // (the MP4's name is in the page's language: _sem-interprete, _no-interpreter, _sin-interprete)
  if (S.out && S.mode === 'person') { S.out.file = outName(); $('#dl').download = S.out.file; }
  navUI(); // (the bar's step name and its button, in the new language)
  // (in the new language too; a pill that had gone stays gone)
  const gone = $('#status').hidden;
  status(S.stKey, S.stF);
  if (gone) $('#status').hidden = true;
}

/** The steps' names: the second one is "Who's who", or "Languages" on the language fallback. */
const stepNames = () => t(S.mode === 'lang' ? 'stepsLang' : 'steps');

function rail() {
  const r = $('#rail');
  // each step is a button: the ones already reached (and still possible) take you back there
  r.replaceChildren(...stepNames().map((name, i) => {
    const now = i === S.step, open = !now && canGo(i);
    // a step reached before that can't be opened now (its languages are being changed) looks not reached
    return el('li', { class: now ? 'now' : open ? 'done' : '' },
      el('button', { type: 'button', disabled: !now && !open, 'aria-current': now ? 'step' : null, onclick: () => { if (open) go(i); } },
        el('b', {}, String(i + 1).padStart(2, '0')), el('span', {}, name)));
  }));
  // the sticky bar and each step's kicker say where you are. The kickers are marked data-kicker:
  // the timeline's grips carry a data-k of their own (editor.js)
  const names = stepNames(), n = names.length, i = S.step;
  const k = () => [t('stepK', { i: i + 1, n }) + ' · ', el('b', {}, names[i])];
  $('#where').replaceChildren(...(i ? k() : []));
  document.querySelectorAll('.step [data-kicker]').forEach(e => e.replaceChildren(...k()));
  $('#prog').style.transform = `scaleX(${i / (n - 1)})`;
}

/** Shows step i. `push` (the default) makes it an entry in the browser's history, so that its back
 *  and forward buttons move between the steps; a move made by those buttons passes false. */
function go(i, push = true) {
  S.step = i;
  S.max = Math.max(S.max, i);
  closePop();
  if (i !== 1) stopSample();
  document.querySelectorAll('.step').forEach(s => { s.hidden = +s.dataset.step !== i; });
  rail();
  if (i === 1) renderStep1();
  if (i === 2) { renderLive(); requestAnimationFrame(() => editor?.show()); } else editor?.pause();
  // the pill: hidden on the review step, back on the others while there is news
  if (i === 2) $('#status').hidden = true; else if (S.stKey && S.stKey !== 'ready') status(S.stKey, S.stF);
  if (i === 3) exportUI();
  if (push) remember(screen());
  navUI();
  progress?.update();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ---- moving between the steps: the bar at the bottom, the rail, and the browser's back / forward

// The screens, in order: 0 the video, 1 who's who (on the language fallback: which languages), 1.5
// which language stays (the same step, the fallback only), 2 the review, 3 the export. Each one
// shown is an entry in the browser's history (`trail` holds the screen of each entry, `n` the one
// shown), so its back button goes back a screen instead of leaving the page, which lost the work.
const H = { n: 0, trail: [0] };
let leaving = false;
const screen = () => (S.step === 1 && S.mode === 'lang' && S.langs ? 1.5 : S.step);
/** Whether step i can be shown now: it was reached before, and what it needs is still there (the
 *  voice confirmed, or the languages and the kept one). */
function canGo(i) {
  if (i === 0) return true;
  if (!S.file || i > S.max) return false;
  if (i < 2) return true;
  return S.mode === 'person' ? !!S.cutReady : S.mode === 'lang' && !!(S.keep && S.langs?.includes(S.keep));
}
function remember(scr) {
  if (H.trail[H.n] === scr) return;
  H.n++;
  H.trail.length = H.n;
  H.trail.push(scr);
  history.pushState({ scr, n: H.n }, '');
}
/** Shows a screen (see H); `push` as in go(). */
function show(scr, push = true) {
  // (1.5 is a screen of the language fallback only)
  if (scr === 1.5 && S.mode !== 'lang') scr = 1;
  if (scr === 1.5 && !S.langs) { if (S.spoken.length) confirmLangs(false); else scr = 1; }
  if (scr === 1 && S.langs) editLangs();
  go(Math.floor(scr), push);
}
/** One screen back: through the browser's history when that is where it leads, so the history
 *  and the page agree. */
function back() {
  const now = screen();
  const to = now === 1.5 ? 1 : now === 2 ? (S.mode === 'lang' && S.langs ? 1.5 : 1) : Math.max(0, now - 1);
  if (H.n > 0 && H.trail[H.n - 1] === to) history.back();
  else show(to);
}
addEventListener('popstate', e => {
  const st = e.state;
  if (!st || st.scr == null) return;
  H.n = st.n;
  let scr = st.scr;
  // a screen that can't be shown any more (its question was changed since, or it was another
  // video's): the nearest before it
  const can = x => canGo(Math.floor(x)) && (x !== 1.5 || (S.mode === 'lang' && (S.langs || S.spoken.length)));
  while (scr > 0 && !can(scr)) scr = scr === 2 ? 1.5 : scr === 1.5 ? 1 : Math.floor(scr) - 1;
  H.trail[H.n] = scr;
  if (scr !== st.scr) history.replaceState({ scr, n: H.n }, '');
  show(scr, false);
});
// a video is loaded: leaving the page loses the work, so the browser asks first (computers; a
// phone's browser doesn't ask)
addEventListener('beforeunload', e => { if (S.file && !leaving) { e.preventDefault(); e.returnValue = ''; } });

/** The step's way on: the label of the bar's right button, whether it can be pressed, and what it does. */
function nextStep() {
  const label = t('next');
  switch (S.step) {
    case 0: return { label, ok: canGo(1), run: () => go(1) };
    // who's who: on as "yes" is (the card's own buttons say yes or swap)
    case 1: if (S.mode !== 'lang') return { label, ok: !!S.roles, run: () => confirmWho(false) };
      return S.langs ? { label, ok: canGo(2), run: () => go(2) } : { label, ok: S.spoken.length > 0, run: () => confirmLangs() };
    case 2: return { label, ok: ready(), run: () => go(3) };
    default: {
      // the export: the download, once the video of the cut as it is now is made
      if (S.out) return { label: t('download'), ok: true, run: () => $('#dl').click() };
      const again = !busy && S.failed != null && S.failed === sigNow() && cut().segs.length > 0;
      return again ? { label: t('make'), ok: true, run: make } : { label: t('download'), ok: false };
    }
  }
}
function navUI() {
  const nav = $('#stepnav');
  // on the cover there is nowhere to go until a video is in
  nav.hidden = S.step === 0 && !S.file;
  document.body.classList.toggle('has-nav', !nav.hidden);
  if (nav.hidden) return;
  const names = stepNames(), i = S.step;
  $('#navBack').style.visibility = i === 0 ? 'hidden' : '';
  $('#navWhere').replaceChildren(el('small', {}, t('stepK', { i: i + 1, n: names.length })), el('b', {}, names[i]));
  const nx = nextStep();
  $('#navNextTxt').textContent = nx.label;
  $('#navNext').disabled = !nx.ok;
}

let hideTimer = 0;
let progress = null; // the analysis pop-up over the review step (progress.js)
/** When the cut becomes ready (or stops being ready: other languages), the review's way on and
 *  the export step follow; and so does the export step when the analysis still moves the cut once
 *  it is ready (`key`: the news that came in). */
let wasReady = false;
function readyNow(key) {
  const r = ready();
  if (r !== wasReady) {
    wasReady = r;
    navUI();
    if (S.step === 3) exportUI();
  } else if (r && S.step === 3 && (STAGE_OF[key] === 'cut' || key === 'ready')) exportUI();
}
function status(key, f) {
  S.stKey = key; S.stF = f;
  const box = $('#status');
  const downloading = S.dl != null && S.dl < 1;
  progress?.update();
  if (S.step === 2) liveMeta();
  readyNow(key);
  // the review step says the same in its own line, and the pill would cover its timeline; the
  // question a wait is for is on the second step itself; the analysis pop-up says it all
  const asking = /^wait/.test(key || '');
  if ((!key && !downloading) || S.step === 2 || (S.step === 1 && (asking || S.mode === 'person')) || progress?.isOpen()) { box.hidden = true; return; }
  // while the speech model downloads, that is the news
  if (downloading && key !== 'ready' && !asking) { key = 'model'; f = S.dl; }
  // downloaded (or cached) but still starting up: on a phone this can take a while
  else if (key === 'lid' && !S.modelReady) { key = 'modelInit'; f = null; }
  box.hidden = false;
  box.classList.toggle('ready', key === 'ready');
  // a key with no text of its own (a stage another part of the page reports) says the stage's name
  const said = t('st.' + key, { p: f != null ? pct(f) : '' }), stage = STAGE_OF[key] ? t('stage.' + STAGE_OF[key]) : '';
  $('#statusTxt').textContent = said !== 'st.' + key ? said : stage ? `${stage}… ${f != null ? pct(f) : ''}` : '';
  $('#statusBar').style.width = key === 'ready' ? '100%' : f != null ? pct(f) : '15%';
  clearTimeout(hideTimer);
  if (key === 'ready') hideTimer = setTimeout(() => { if (S.stKey === 'ready') box.hidden = true; }, 5000);
}

function fail(e, where) {
  console.error(where || '', e);
  const code = e?.code;
  const named = code && t('err.' + code) !== 'err.' + code;
  const msg = code === 'codec' ? t('err.codec', { c: e.codec || '?' })
    : named ? t('err.' + code)
      : t('err.generic', { m: e?.message || String(e) });
  // the step, what the browser said and how the page ran, for whoever helps fix it
  const said = named || code === 'codec' ? String(e?.message || '').slice(0, 160) : '';
  const detail = [where, said, `${PHONE ? 'phone' : 'computer'} · ${SIZE} · ${crossOriginIsolated ? 'isolated' : 'not isolated'}`].filter(Boolean).join(' · ');
  const box = $('#error');
  box.replaceChildren(el('span', {}, msg), el('small', { class: 'detail' }, detail));
  box.hidden = false;
  // the analysis pop-up shows it too; elsewhere it sits below the step on a phone: bring it into view
  progress?.update();
  if (!progress?.isOpen()) requestAnimationFrame(() => box.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
  navUI();
}

// ------------------------------------------------------------------------------- 01 upload

/** What the page cannot work without: WebCodecs to decode and encode, a worker for the speech model. */
const supported = () => typeof VideoDecoder !== 'undefined' && typeof VideoEncoder !== 'undefined'
  && typeof Worker !== 'undefined';

async function onFile(file) {
  if (!file) return;
  if (!supported()) { fail(Object.assign(new Error('browser'), { code: 'browser' })); return; }
  $('#error').hidden = true;
  S.file = file;
  S.threads = 0;
  savedSig = null;
  // nothing of the video before counts any more: its audio, its voices and who is who, its
  // languages, its cut, its transcript and its MP4 (one being made is stopped). The languages chosen
  // for it are offered again, to confirm for this one, if it falls back to them too
  cancel(S.pieceJob); cancel(S.voJob); cancel(S.lidJob); cancel(S.tjob);
  job?.ac.abort();
  clearTimeout(keepT);
  stopSample();
  S.run = (S.run || 0) + 1; // a new count in the analysis pop-up
  S.voP = null; S.vo = null; S.voices = null; S.voJob = null; S.pieceJob = null; S.voFail = false;
  S.mode = null; S.roles = null;
  S.pcm = null; S.kw = null; S.kwRaw = null;
  S.lidJob = null; S.heard = false; S.prepared = false; S.pieces = null; S.cal = null; S.probs = null; S.lidLangs = null;
  if (S.langs) S.spoken = S.langs.slice();
  S.langs = null; S.keep = null;
  resetText();
  dropOut();
  S.max = 0;
  try {
    S.src = await openVideo(file);
  } catch (e) { S.file = null; fail(e); return; }
  if (!S.src.hasAudio) { S.file = null; fail(Object.assign(new Error('no audio'), { code: 'noaudio' })); return; }
  S.url = URL.createObjectURL(file);
  S.fps = outFps(S.src.fps);
  // the review step's editor plays the original; the word review has its own small player for the
  // moment in question
  if (!editor) editor = createEditor(editorApi());
  editor.load(S.url, S.src.duration);
  S.clip = WORDS ? el('video', { class: 'clipv', playsinline: true, preload: 'auto', src: S.url }) : null;
  S.clip?.addEventListener('timeupdate', () => { if (S.clip.currentTime >= S.clipEnd) S.clip.pause(); });
  $('#filecard').replaceChildren(
    el('span', {}, el('b', {}, file.name)),
    el('span', {}, mmss(S.src.duration)),
    el('span', {}, `${S.src.W}×${S.src.H}`),
    el('span', {}, `${(file.size / 1048576).toFixed(0)} MB`));
  go(1);
  stayAwake('analysis', true);
  // (a video replaced by another one meanwhile fails quietly: its jobs were let go)
  analyze().catch(e => { if (S.file !== file || e?.code === 'cancelled') return; status(null); fail(e, 'analyze'); });
}

/** The loudness of the preview's copy of the sound, every 10 ms, for its level (level.js): measured
 *  in parts while the rest goes on (a second or two an hour of video on a phone). `raw`: with the
 *  voice clean-up undone, for a preview without it (only once the clean-up is turned off). */
function measure(pcm, raw) {
  const key = raw ? 'kwRaw' : 'kw';
  if (!pcm || S[key] || S[key + 'P'] === pcm) return;
  S[key + 'P'] = pcm;
  energies(pcm, { pre: raw ? undoVoice : null }).then(K => {
    if (S.pcm !== pcm || !K) return;
    S[key] = K;
    if (ready()) editor?.update();
  }, e => console.warn('loudness', e)).finally(() => { if (S[key + 'P'] === pcm) S[key + 'P'] = null; });
}

/** Everything that needs no answer from the user: the audio, split into pieces where there is
 *  speech, who speaks when, and then which way the video is cut (pickMode). */
async function analyze() {
  // (each step checks that the video is still the one it started for)
  const file = S.file;
  status('ffmpeg', 0);
  await ffmpegLoad((got, total) => status('ffmpeg', total ? got / total : 0));
  if (S.file !== file) return;
  status('audio', 0);
  const a16 = await audio16k(file, s => status('audio', s / S.src.duration));
  const pcm = previewAudio(); // the sound of the preview (editor.js) and of the voice samples
  if (S.file !== file) return;
  S.pcm = pcm;
  measure(pcm, false);
  S.heard = true;
  // on a phone ffmpeg's memory goes back before the speech model needs it (it comes back to make the video)
  if (PHONE) ffmpegFree();
  S.duration = a16.length / 16000;
  await keepAudio(a16);
  let first = a16;
  status('speech', 0);
  const P = await retrying('analyze', async () => {
    const a = first || await keptAudio();
    first = null;
    // (each video's audio job has its own id, so a second video's answer is never the first one's)
    const id = S.pieceJob = ++jobs;
    return ask({ type: 'audio', id, audio: a }, 'pieces', [a.buffer]);
  }, () => S.file === file);
  if (S.file !== file) return;
  if (!P.pieces.length) {
    // no speech at all (a silent video): no voices to tell apart and nothing to cut, so neither the
    // voices nor the language fallback (and its download) are tried
    stayAwake('analysis', false);
    status(null);
    S.file = null;
    go(0);
    fail(Object.assign(new Error('no speech'), { code: 'nospeech' }));
    return;
  }
  S.pieces = P.pieces;
  S.db = new Float32Array(P.db);
  S.prepared = true;
  changed();
  // who speaks when, at once: nothing is asked before it
  await voicesOnce();
  if (S.file !== file) return;
  pickMode();
}

/** The voices count when they are far enough apart (voices.js, check) and two of them take turns
 *  as a speaker and an interpreter do (findRoles). */
const separable = c => !!c && c.sep >= V.SEP && c.agree >= V.AGREE && c.share >= V.SHARE;

/** After the voices: the cut by person when they can be told apart, else the language fallback. */
function pickMode() {
  let roles = null;
  try { roles = S.vo && separable(S.vo.check) ? findRoles(S.pieces, S.vo) : null; } catch (e) { console.warn('who is who left out:', e?.message || e); }
  S.mode = roles ? 'person' : 'lang';
  S.roles = roles;
  if (roles) console.info('who is who', JSON.stringify(roles));
  // nothing runs until the question is answered (the language path keeps the screen on again for
  // its own work)
  stayAwake('analysis', false);
  status(roles ? 'waitWho' : 'waitLangs');
  rail();
  if (S.step === 1) renderStep1();
  navUI();
  progress?.update();
}

/** The language of each piece, among the ones the user said the video has. */
async function findLangs() {
  const langs = S.langs.slice(), id = ++jobs;
  cancel(S.lidJob);
  S.lidJob = id; S.lidLangs = langs; S.cal = null; S.probs = null; S.cutReady = false;
  stayAwake('analysis', true);
  $('#error').hidden = true;
  if (S.step === 1) renderLangs();
  let probs;
  if (langs.length === 1) probs = S.pieces.map(() => ({ [langs[0]]: 1 }));
  else {
    // who speaks when, first: the pieces the languages are found for are the ones split by voice
    await voicesOnce();
    if (S.lidJob !== id) return;
    status('lid', 0);
    try {
      // on phones a fresh worker every LID_BATCH pieces
      const n = S.pieces.length, step = PHONE ? LID_BATCH : n;
      probs = [];
      for (let from = 0; from < n; from += step) {
        const r = await retrying('lid', async () => {
          if (from) { await fresh(() => S.lidJob === id); if (S.lidJob !== id) throw Object.assign(new Error('cancelled'), { code: 'cancelled' }); }
          return ask({ type: 'lid', id, device: DEVICE, size: SIZE, langs, from, to: from + step }, 'lid');
        }, () => S.lidJob === id);
        probs.push(...r.probs);
      }
    } catch (e) {
      // the same languages confirmed again try again
      if (S.lidJob === id) S.lidLangs = null;
      return;
    }
  }
  if (S.lidJob !== id) return;
  S.probs = probs;
  S.cal = calibrate(S.pieces, probs, langs, { given: true });
  // each voice's language, from the pieces Whisper is sure of; then a clear voice decides its pieces
  const v = S.cal.langs.length > 1 && S.vo ? voiceLangs(S.pieces, S.cal, S.vo) : null;
  S.voices = v && { on: v.on, agree: v.agree, names: v.names, changed: v.changed || [], n: S.vo.voices.length, seconds: S.vo.seconds };
  if (v?.on) { S.cal.items = v.items; S.cal.time = v.time; }
  changed();
  if (S.step === 1) renderLangs();
  if (S.keep && langs.includes(S.keep)) placeCut();
  else status('waitLang');
}

/** The languages and the kept one are known: the cut is placed (blocksNow), and the review can
 *  start. The transcript of the kept language follows, for the words on the timeline. */
function placeCut() {
  status('edges', 0);
  // a piece whose language stays unclear is kept (better a few words of the other language than a
  // word of the kept one lost), and so is one where both voices speak at once, and a short other
  // voice in the middle of the kept one
  S.autoKeep = bridge(S.pieces, S.pieces.map((p, i) => { const it = S.cal.items[i]; return it.lang === S.keep || !!it.unsure || !!it.both; }));
  S.cutReady = true;
  changed();
  status('edges', 1);
  status('ready');
  // the screen needn't stay on for the timeline's words (the word review waits for them)
  if (!WORDS) stayAwake('analysis', false);
  if (S.step === 2) liveMeta();
  transcribe();
}

/** The interpreter is known (confirmWho): the cut is every piece of the other voices, and of none
 *  (better a breath of the interpreter than a word of the preacher lost), and every quiet piece
 *  that isn't clearly the interpreter's (personKeep), with a short interpreter part between two
 *  kept ones kept too (bridge). The edges follow as on the language path (blocksNow). */
function placeWho() {
  S.autoKeep = bridge(S.pieces, personKeep(S.pieces, S.vo, S.roles));
  S.cutReady = true;
  changed();
  status('ready');
}

/** Who speaks when (voices.js), once per video, right after the pieces: a piece in which the voice
 *  changes with no pause is split there. The cut by person needs it; if it fails, the pieces stay
 *  as they are and the video falls back to the cut by language (pickMode). */
function voicesOnce() {
  S.voP ??= (async () => {
    const file = S.file;
    S.voJob = ++jobs;
    status('voice', 0);
    try {
      let r;
      for (let n = 1; ; n++) {
        try { r = await ask({ type: 'voice', id: S.voJob }, 'voice'); break; } catch (e) {
          // a worker that stopped, a download that failed or memory that ran out: tried again in a
          // new worker, up to three times in all, after a longer pause each time (on a phone the
          // last on one thread, as in retrying); anything else, and the voices are left out
          if (n >= 3 || !retryable(e) || S.file !== file) throw e;
          console.warn(`voices: ${e.message}, try ${n + 1} of 3`);
          status('retry');
          if (PHONE && n >= 2) S.threads = 1;
          try { await park(); } catch (x) { try { worker?.terminate(); } catch (y) { /* gone */ } worker = null; parked = { lost: true }; }
          await sleep(1500 * n);
          if (S.file !== file) throw e;
          S.voJob = ++jobs;
          status('voice', 0);
        }
      }
      if (S.file !== file || !r.vo) return;
      S.pieces = r.vo.pieces;
      S.vo = { info: r.vo.info, voices: r.vo.voices, check: r.vo.check, reach: r.vo.reach || {}, seconds: r.seconds };
      changed();
    } catch (e) {
      console.warn('voices left out:', e?.message || e);
      // the fallback then says the voices couldn't be heard, not that they sound alike
      if (S.file === file && e?.code !== 'cancelled') S.voFail = true;
      // after a worker that stopped, a pause before the next one starts: a phone needs a moment to
      // take back the memory of the ones before (as in retrying)
      if (e?.code === 'worker' && PHONE) await sleep(3000);
    }
  })();
  return S.voP;
}

// ------------------------------------------------------------------------------- 02 who's who

/** The second step, for the way the video is cut: the voice to confirm (also while the voices are
 *  still being found, behind the pop-up), or the language questions. */
function renderStep1() {
  const lang = S.mode === 'lang';
  $('#fallback').textContent = t(S.voFail ? 'who.fallbackErr' : 'who.fallback');
  $('#who').hidden = lang;
  if (lang) renderLangs();
  else { $('#q1').hidden = true; $('#q2').hidden = true; renderWho(); }
}

/** The samples of the two voices: [s, e] or null. */
const sampleOf = which => (S.roles && S.vo && S.pieces ? voiceSample(S.pieces, S.vo, S.roles[which]) : null);

/** One question: is this the preacher's voice? With a sample of it, and a smaller one of the
 *  other voice, the interpreter. "Yes" keeps the guess and "no" swaps the two; both go on to the
 *  review. Back here later, the card shows the choice made, which can be swapped again. */
function renderWho() {
  const r = S.roles;
  for (const [which, id] of [['main', '#whoMain'], ['interp', '#whoInterp']]) {
    const b = $(id), span = sampleOf(which);
    b.disabled = !span || !S.pcm;
    b.querySelector('small').textContent = span ? t('who.at', { t: mmss(span[0]).replace(/\.\d$/, '') }) : '';
    const on = sample?.which === which;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
  $('#whoNote').hidden = !r || r.sure || !!S.cutReady;
  $('#whoChosen').hidden = !(r && S.cutReady);
  $('#whoChosen').textContent = t('who.chosen') + (S.cutReady && S.ops?.length ? ' ' + t('who.edits') : '');
  $('#whoYes').disabled = $('#whoSwap').disabled = !r;
}

/** "Yes" (swap false) or "no, swap" (true): the cut follows, and the review is next. A change of
 *  who is who starts the review's edits again (they were made on the other cut). */
function confirmWho(swap) {
  if (!S.roles) return;
  stopSample();
  if (swap) S.roles = { ...S.roles, main: S.roles.interp, interp: S.roles.main, swapped: !S.roles.swapped };
  if (swap || !S.cutReady) { S.langDec = {}; S.ops = []; placeWho(); }
  renderWho();
  go(2);
  // (the card's buttons are hidden now: the review's question takes the focus)
  $('#reviewQ')?.focus({ preventScroll: true });
}

// ---- the samples, played from the preview's copy of the sound (24 kHz, 16-bit) with Web Audio,
// started in the tap itself (a phone lets sound start only from a tap). One at a time; a second
// tap on the one playing stops it.
let sample = null, sampleAC = null;
const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function stopSample() {
  const p = sample;
  sample = null;
  if (p) {
    try { p.src.onended = null; p.src.stop(); } catch (e) { /* ended already */ }
    clearTimeout(p.timer);
  }
  if (S.step === 1 && S.mode !== 'lang') renderWho();
}
/** A 16-bit mono WAV of samples x at rate R: the samples' way out on an iPhone that has no Audio
 *  Session API (before iOS 16.4), where Web Audio makes no sound with the ringer switch off but an
 *  audio element does. */
function wavOf(x, R) {
  const b = new ArrayBuffer(44 + 2 * x.length), d = new DataView(b), w = (o, str) => { for (let i = 0; i < str.length; i++) d.setUint8(o + i, str.charCodeAt(i)); };
  w(0, 'RIFF'); d.setUint32(4, 36 + 2 * x.length, true); w(8, 'WAVE'); w(12, 'fmt '); d.setUint32(16, 16, true);
  d.setUint16(20, 1, true); d.setUint16(22, 1, true); d.setUint32(24, R, true); d.setUint32(28, 2 * R, true);
  d.setUint16(32, 2, true); d.setUint16(34, 16, true); w(36, 'data'); d.setUint32(40, 2 * x.length, true);
  for (let k = 0; k < x.length; k++) d.setInt16(44 + 2 * k, Math.max(-32768, Math.min(32767, Math.round(x[k] * 32767))), true);
  return new Blob([b], { type: 'audio/wav' });
}
function playSample(which) {
  const was = sample?.which;
  stopSample();
  if (was === which) return;
  const span = sampleOf(which), pcm = S.pcm;
  if (!span || !pcm?.data?.length) return;
  try {
    const R = pcm.rate, D = pcm.data, f0 = Math.max(0, Math.floor(span[0] * R)), f1 = Math.min(D.length, Math.ceil(span[1] * R));
    if (f1 - f0 < R * 0.2) return;
    // as loud as the other voice's sample (the interpreter's microphone is often quieter), faded
    // in and out so it doesn't click
    let peak = 1;
    for (let f = f0; f < f1; f++) { const a = Math.abs(D[f]); if (a > peak) peak = a; }
    // (the copy is 6 dB down, ffmpeg.js PREVIEW_SCALE)
    const g = Math.min(8, 0.8 * 32768 / peak) / 32768, F = Math.round(0.02 * R), n = f1 - f0;
    const fill = x => { for (let k = 0; k < n; k++) x[k] = D[f0 + k] * g * Math.min(1, k / F, (n - 1 - k) / F); return x; };
    let src;
    if (IOS && !navigator.audioSession) {
      const a = new Audio(URL.createObjectURL(wavOf(fill(new Float32Array(n)), R)));
      a.play().catch(() => {});
      src = { stop: () => { a.pause(); URL.revokeObjectURL(a.src); }, set onended(f) { a.onended = f; } };
    } else {
      if (!sampleAC) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        // plays with the ringer switch off, as a video does
        try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* no Audio Session API */ }
        sampleAC = new AC();
      }
      const ac = sampleAC;
      // (always: Safari can still say 'running' for a context that is not)
      ac.resume().catch(() => {});
      const buf = ac.createBuffer(1, n, R);
      fill(buf.getChannelData(0));
      src = ac.createBufferSource();
      src.buffer = buf;
      src.connect(ac.destination);
      src.start();
    }
    const p = sample = { which, src, timer: 0 };
    // (onended, and a timer in case a browser doesn't say it ended)
    // (stop() lets go of the WAV's address too)
    const end = () => { if (sample === p) { try { p.src.stop(); } catch (e) { /* ended */ } sample = null; renderWho(); } };
    src.onended = end;
    p.timer = setTimeout(end, (n / R) * 1000 + 400);
    const b = $(which === 'main' ? '#whoMain' : '#whoInterp');
    b.style.setProperty('--len', `${(n / R).toFixed(2)}s`);
    renderWho();
  } catch (e) { console.warn('sample', e); sample = null; }
}

// ------------------------------------------------------------------------------- 02 languages

/** The language fallback: two questions on one step, which languages the video has, then which one
 *  stays. */
function renderLangs() {
  const second = !!S.langs;
  $('#who').hidden = true;
  $('#q1').hidden = second;
  $('#q2').hidden = !second;
  if (!second) {
    $('#spoken').replaceChildren(...LANGS.map(l => {
      const on = S.spoken.includes(l);
      return el('button', { class: `lang pick${on ? ' on' : ''}`, 'aria-pressed': String(on), onclick: () => toggleSpoken(l) },
        el('span', { class: 'code' }, l.toUpperCase()), el('span', { class: 'nm' }, t('lang.' + l)), el('span', { class: 'tick', 'aria-hidden': 'true' }));
    }));
    return;
  }
  $('#chosen').replaceChildren(t('inVideo') + ' ', el('b', {}, S.langs.map(l => t('lang.' + l)).join(' · ')), ' ',
    el('button', { class: 'linkbtn', onclick: () => back() }, t('change')));
  const share = S.cal?.time || {};
  $('#langs').replaceChildren(...S.langs.map(l => el('button', { class: `lang${S.keep === l ? ' on' : ''}`, onclick: () => pickKeep(l) },
    el('span', { class: 'code' }, l.toUpperCase()), el('span', { class: 'nm' }, t('lang.' + l)),
    el('span', {}, el('div', { class: `meter${S.cal ? '' : ' busy'}` }, el('i', { style: `width:${S.cal ? pct(share[l] || 0) : '0%'}` })),
      el('div', { class: 'pct' }, S.cal ? t('share', { p: Math.round((share[l] || 0) * 100) }) : t('measuring'))))));
}

function toggleSpoken(l) {
  S.spoken = S.spoken.includes(l) ? S.spoken.filter(x => x !== l) : [...S.spoken, l];
  renderLangs();
  navUI();
}

function editLangs() {
  clearTimeout(keepT);
  S.spoken = S.langs.slice();
  S.langs = null;
  renderLangs();
  navUI();
}

/** The first answer. `push` as in go(): the second question is a screen of its own in the history. */
function confirmLangs(push = true) {
  if (!S.spoken.length) return;
  const langs = LANGS.filter(l => S.spoken.includes(l));
  const same = S.lidLangs && S.lidLangs.join() === langs.join();
  S.langs = langs;
  if (!same) {
    cancel(S.lidJob); cancel(S.tjob);
    S.lidJob = S.tjob = null; S.cal = null; S.lidLangs = null; S.voices = null;
    if (S.keep && !langs.includes(S.keep)) S.keep = null;
    resetText();
    if (S.prepared) findLangs();
  }
  renderLangs();
  if (push) remember(1.5);
  navUI();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  // one language: nothing to choose, nothing to cut
  if (langs.length === 1) pickKeep(langs[0]);
}

function pickKeep(l) {
  const changed = S.keep !== l;
  S.keep = l;
  renderLangs();
  // before the languages are known the transcript waits for them (findLangs starts it)
  if (changed) { resetText(); if (S.cal) placeCut(); }
  clearTimeout(keepT);
  keepT = setTimeout(() => { if (S.langs && S.keep === l && S.step === 1) go(2); }, 250);
}
let keepT = 0;

// ------------------------------------------------------------------------------- transcription

/** Whether piece i stays: the user's switch on the timeline, else the automatic cut's (placeCut). */
const keptPiece = i => S.langDec[i] ?? !!S.autoKeep?.[i];
const keepFlags = () => S.pieces.map((p, i) => keptPiece(i));

function resetText() {
  cancel(S.tjob);
  S.tjob = null; S.words = []; S.asrDone = false; S.wordsLang = null; S.asrK = 0; S.asrN = 0;
  S.langDec = {}; S.fixes = {}; S.ops = []; S.cutReady = false; S.autoKeep = null; S.asrHeld = false;
  resetLive();
  changed();
}

/** The words of the kept language, window by window, for the timeline (the cut doesn't wait for
 *  them). With `resume`, it goes on from the window where it was held (holdWords). */
async function transcribe(resume = false) {
  cancel(S.tjob);
  const lang = S.keep, id = ++jobs;
  S.tjob = id;
  if (!resume) {
    S.wordsLang = lang; S.words = []; S.asrDone = false; S.asrK = 0; S.asrN = 0; S.asrBase = 0;
    S.probsK = 0; S.winBase = []; S.winN = []; S.redo = {};
    // what the automatic cut keeps: the words heard are the ones that stay
    S.tblocks = autoBlocks();
    resetLive();
    changed();
  }
  // while a video is being made the transcript waits for it (make() goes on with it after)
  if (busy) { S.tjob = null; S.asrHeld = true; return; }
  // the transcript only reports where it is the review (the word review); otherwise it fills the
  // timeline's words quietly
  if (WORDS) status('asr', S.asrN ? S.asrK / S.asrN : 0);
  try {
    // on phones one window per worker (a fresh one before the first, after the language step); how
    // sure Whisper was of each word is asked only by the word review
    const msg = { type: 'transcribe', id, device: DEVICE, size: SIZE, lang, thr: WEAK, skip: [], alts: WORDS, probs: WORDS, blocks: S.tblocks.map(b => ({ s: b.s, e: b.e })) };
    // (the word review goes on from the first window whose scores haven't come)
    let k0 = !resume ? 0 : WORDS ? S.probsK : S.asrK, base = !resume ? 0 : S.winBase[k0] ?? S.asrBase;
    if (resume && S.asrN && k0 >= S.asrN) k0 = null;
    while (k0 != null) {
      const r = await retrying('transcribe', async n => {
        if (PHONE) { await fresh(() => S.tjob === id); if (S.tjob !== id) throw Object.assign(new Error('cancelled'), { code: 'cancelled' }); }
        // after a stop, from the first window whose scores haven't come (if its words have, they
        // stay as they are: see onWords)
        if (n > 1) { k0 = WORDS ? S.probsK : S.asrK; base = S.winBase[k0] ?? S.asrBase; if (S.asrN && k0 >= S.asrN) return { next: null }; }
        return ask({ ...msg, k0, k1: PHONE ? k0 + 1 : undefined, base }, 'transcribed');
      }, () => S.tjob === id);
      k0 = r.next; base = r.base;
    }
  } catch (e) {
    if (e?.code !== 'cancelled') console.warn('words left out:', e?.message || e);
    // a transcript that failed is let go (the cut doesn't need it): the analysis is over
    if (S.tjob === id) { S.tjob = null; if (WORDS) status(null); stayAwake('analysis', false); }
    return;
  }
  if (S.tjob !== id) return;
  S.asrDone = true;
  changed();
  stayAwake('analysis', false);
  if (WORDS) status('ready');
  moveCaret();
  if (S.step === 2) liveMeta();
  if (S.step === 3) renderSummary();
}

// ------------------------------------------------------------------------------- 03 live text

const L = { paras: [], wordEl: [], winTo: [], caret: null };

function resetLive() {
  closePop();
  S.doubts = [];
  L.paras = []; L.wordEl = []; L.winTo = [];
  L.caret = el('span', { class: 'caret', 'aria-hidden': 'true' });
  $('#live').replaceChildren(el('div', { class: 'live-empty', 'aria-hidden': 'true' }, el('i'), el('i'), el('i')));
  liveMeta();
}

/** The word review (?review=words) is the language path's only: it shows the transcript above the
 *  editor, with its own title. */
const wordReview = () => WORDS && S.mode === 'lang';
function setReviewTexts() {
  $('#live').hidden = !wordReview();
  const q = $('#reviewQ');
  q.dataset.t = wordReview() ? 'textQ' : 'reviewQ';
  q.textContent = t(q.dataset.t);
}
function renderLive() {
  setReviewTexts();
  // (the word review's hint is its lede; the cut's own is a small help line)
  $('#textHint').classList.toggle('help', !wordReview());
  $('#textHint').textContent = t(wordReview() ? 'textHintWords' : 'reviewHint', { lang: t('lang.' + (S.keep || 'pt')) });
  liveMeta();
}

const openDoubts = () => S.doubts.filter(d => d.fixed == null).length;

/** The line above the timeline: the voices, and (in the word review) how many doubts are open.
 *  (What the analysis is doing is in the pop-up over the step until it is done.) */
function liveMeta() {
  const box = $('#liveBar');
  if (!box) return;
  const n = openDoubts();
  box.replaceChildren(...[
    S.voices?.on ? el('span', { class: 'voices', title: t('voicesTip') }, t('voicesOn', { n: S.cal.langs.length })) : null,
    WORDS && (S.doubts.length || S.asrDone) ? el('span', { class: `count${n ? '' : ' none'}` },
      n ? t(n === 1 ? 'doubt1' : 'doubtN', { n }) : t('noDoubts')) : null,
  ].filter(Boolean));
}

/** The piece a word belongs to: the one in its block it overlaps most. */
function pieceOf(w) {
  const ps = S.tblocks[w.b]?.pieces || S.pieces.map((p, i) => i);
  let best = ps[0], ov = -Infinity;
  for (const i of ps) {
    const p = S.pieces[i];
    const o = Math.min(w.e, p.e) - Math.max(w.s, p.s);
    if (o > ov) { ov = o; best = i; }
  }
  return best;
}
const blockOf = pi => S.tblocks.findIndex(b => b.pieces.includes(pi));

/** One paragraph per kept stretch, with its time in the margin. Blocks arrive in order. */
function para(b) {
  if (!L.paras[b]) {
    $('#live .live-empty')?.remove();
    L.paras[b] = el('p', { class: 'para' }, el('span', { class: 'tc' }, mmss(S.tblocks[b].s).slice(0, 5)));
    $('#live').append(L.paras[b]);
  }
  return L.paras[b];
}

const appendInline = (host, node) => {
  const last = host.lastChild;
  if (last && !(last.classList && (last.classList.contains('tc') || last.classList.contains('caret')))) host.append(' ');
  host.append(node);
};

function onWords(m) {
  if (m.id !== S.tjob) return;
  // a window run again after its worker stopped: its words are on the page already, and its scores
  // are used only if Whisper heard the same number of words again
  if (m.k < S.asrK) { S.redo[m.k] = m.words.length === S.winN[m.k]; return; }
  S.asrK = m.k + 1; S.asrN = m.n; S.asrBase = m.base + m.words.length;
  S.winBase[m.k] = m.base; S.winN[m.k] = m.words.length;
  if (WORDS) status('asr', (m.k + 1) / m.n);
  L.winTo[m.k] = m.to;
  // the words come in one go per window; they are revealed one after the other, as if typed
  const step = Math.min(45, 2800 / Math.max(1, m.words.length));
  let delay = 0;
  m.words.forEach((w, j) => {
    const i = m.base + j;
    S.words[i] = w;
    w.piece = pieceOf(w);
    const span = el('span', { class: 'w in', style: `animation-delay:${Math.round(delay)}ms` }, w.w);
    delay += step;
    L.wordEl[i] = span;
    const host = para(w.b ?? blockOf(w.piece));
    appendInline(host, span);
  });
  moveCaret();
  liveMeta();
  changed();
  if (popRec) placePop(popRec.el);
}

function onProbs(m) {
  if (m.id !== S.tjob) return;
  S.probsK = Math.max(S.probsK, m.k + 1);
  if (S.redo[m.k] === false || m.k < S.probsK - 1) return;
  m.p.forEach((p, j) => { if (S.words[m.base + j]) S.words[m.base + j].p = p; });
  const ws = S.words.slice(m.base, m.base + m.p.length);
  // the word review marks every doubtful word (only it asks for the scores)
  for (const g of weakGroups(ws, WEAK, [])) wrapDoubt({ from: m.base + g.from, to: m.base + g.to, wi: m.base + g.wi }, 'word');
  liveMeta();
  changed();
  if (popRec) placePop(popRec.el);
}

/** Marks words from..to as one doubt (red): `word` asks which reading is right, `edge` whether
 *  they are in the kept language. */
function wrapDoubt({ from, to, wi }, kind) {
  const first = L.wordEl[from], last = L.wordEl[to];
  if (!first || !last || first.parentNode !== last.parentNode) return;
  const d = el('span', { class: 'doubt word', role: 'button', tabindex: '0' });
  first.before(d);
  for (let n = first; n;) {
    const next = n.nextSibling;
    if (n.classList) { n.classList.remove('in'); n.style.animationDelay = ''; }
    d.append(n);
    if (n === last) break;
    n = next;
  }
  const heard = S.words.slice(from, to + 1).map(w => w.w).join(' ');
  d._rec = kind === 'word' ? { kind, from, to, wi, heard, alts: null, fixed: null, el: d } : { kind, from, to, heard, keep: null, el: d };
  S.doubts.push(d._rec);
}

/** A doubt that is no longer one: its words go back to plain text. */
function dropDoubt(rec) {
  const d = rec.el;
  if (d?.parentNode) { d.replaceWith(...d.childNodes); }
  S.doubts = S.doubts.filter(x => x !== rec);
  if (popRec === rec) closePop();
}

/** A suggested spelling, without stray quotes, keeping the punctuation the heard word ended with. */
function tidyAlt(alt, heard) {
  let a = alt.trim().replace(/^["“”'«»(]+|["“”'«»)]+$/g, '');
  const tail = (heard.match(/[.,!?;:…]+$/) || [''])[0];
  if (tail && !/[.,!?;:…]$/.test(a)) a += tail;
  return a;
}

function onAlts(m) {
  if (m.id !== S.tjob) return;
  const rec = S.doubts.find(d => d.kind === 'word' && d.from === m.from);
  if (!rec) return;
  // the whole doubtful stretch, with the least sure word swapped for each suggestion
  const opts = [];
  for (const alt of m.alts || []) {
    const text = S.words.slice(rec.from, rec.to + 1).map((w, k) => (rec.from + k === m.wi ? tidyAlt(alt.text, w.w) : w.w)).join(' ').trim();
    if (text && text !== rec.heard && !opts.includes(text)) opts.push(text);
  }
  rec.alts = opts;
  if (popRec === rec) fillPop(rec);
}

function moveCaret() {
  if (!L.caret) return;
  if (S.asrDone || !S.tjob) { L.caret.remove(); return; }
  const last = L.paras.filter(Boolean).at(-1);
  if (last) last.append(L.caret);
}

// ---- the doubt pop-up: right above the red text, while Whisper carries on

let popRec = null;

function openPop(rec) {
  popRec = rec;
  fillPop(rec);
  $('#pop').hidden = false;
  placePop(rec.el);
  playClip(rec);
}

function fillPop(rec) {
  const pop = $('#pop');
  const head = el('div', { class: 'pop-head' }, S.clip,
    el('div', { class: 'pop-t' },
      el('h4', {}, t('whichRight')),
      el('button', { class: 'linkbtn', type: 'button', onclick: () => playClip(rec) }, '↺ ' + t('listen'))),
    el('button', { class: 'x', type: 'button', 'aria-label': t('close'), onclick: closePop }, '×'));
  // the two likeliest readings: what Whisper heard, and its best other guess
  const opts = [rec.heard, ...(rec.alts || []).slice(0, 1)];
  const input = el('input', { value: rec.fixed ?? '', placeholder: t('typeIt'), spellcheck: 'true', autocomplete: 'off', enterkeyhint: 'done' });
  const body = [
    el('div', { class: 'choices' }, opts.map(o => el('button', { class: `opt${(rec.fixed ?? null) === o ? ' on' : ''}`, type: 'button', onclick: () => resolveWord(rec, o) }, o)),
      rec.alts ? null : el('span', { class: 'small looking' }, t('looking'))),
    el('form', { class: 'fix', onsubmit: e => { e.preventDefault(); resolveWord(rec, input.value); } }, input, el('button', { class: 'btn primary sm', type: 'submit' }, 'OK')),
  ];
  pop.replaceChildren(head, ...body, el('i', { class: 'arrow', 'aria-hidden': 'true' }));
}

function placePop(anchor) {
  const pop = $('#pop');
  if (pop.hidden || !anchor.isConnected) return;
  const r = anchor.getClientRects()[0] || anchor.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  const left = Math.max(12, Math.min(vw - pw - 12, r.left + r.width / 2 - pw / 2));
  const above = r.top - ph - 14 >= 70; // below the sticky top bar
  pop.classList.toggle('below', !above);
  pop.style.left = `${left + window.scrollX}px`;
  pop.style.top = `${(above ? r.top - ph - 14 : r.bottom + 14) + window.scrollY}px`;
  pop.style.setProperty('--ax', `${Math.max(18, Math.min(pw - 18, r.left + r.width / 2 - left))}px`);
}

function closePop() {
  const pop = $('#pop');
  if (pop) pop.hidden = true;
  S.clip?.pause();
  popRec = null;
}

function playClip(rec) {
  const v = S.clip;
  if (!v) return;
  const a = S.words[rec.from].s - 0.8, b = S.words[rec.to].e + 0.5;
  S.clipEnd = Math.min(S.src.duration, b);
  try { v.currentTime = Math.max(0, a); } catch (e) { /* not ready yet */ }
  v.play().catch(() => {});
}

function resolveWord(rec, text) {
  text = text.trim();
  if (!text) return;
  rec.fixed = text;
  S.fixes[rec.from] = text;
  rec.el.replaceChildren(text);
  rec.el.classList.add('ok');
  closePop();
  liveMeta();
}

// Every change the user makes on the review step goes into S.ops, which Undo takes back one at a
// time: the editor's {keep, s, e} stretches and {split} points, and {dec} for pieces switched on the
// timeline (what each changed, and from what).
/** Keep (true) or cut (false) for pieces ({piece}), as one step to undo. */
function decide(list) {
  const op = { dec: [] };
  for (const [x, keep] of list) {
    op.dec.push({ piece: x.piece, was: S.langDec[x.piece] });
    S.langDec[x.piece] = keep;
  }
  S.ops.push(op);
}
function undoDec(op) {
  for (const d of [...op.dec].reverse()) {
    if (d.was == null) delete S.langDec[d.piece]; else S.langDec[d.piece] = d.was;
  }
}

// ------------------------------------------------------------------------------- the editor

let editor = null;
/** The cut (or what it is made of) changed: the timeline follows, and a video being made of the
 *  cut before is stopped, whichever step is showing. */
function changed() {
  editor?.update();
  if (job && job.sig !== sigNow()) job.ac.abort();
}

/** What the review step's editor reads, and how it gives back the user's answers and edits. */
function editorApi() {
  const other = i => S.cal.items[i].lang !== S.keep ? S.cal.items[i].lang : (S.cal.langs.find(l => l !== S.keep) || S.cal.items[i].lang);
  // who speaks in piece i: the preacher, the interpreter, a third voice, or no clear voice
  const who = i => {
    const x = S.vo?.info[i], v = x?.v ?? -1;
    if (isInterp(S.pieces[i], x, S.roles)) return 'interp';
    return v === S.roles.main ? 'main' : v >= 0 && v !== S.roles.interp ? 'other' : 'none';
  };
  return {
    t: (k, o) => t(k, o),
    editable: () => !!(S.cutReady && S.pieces),
    segments: () => (S.cutReady && S.pieces ? blocksNow() : []),
    pieces: () => S.pieces || [],
    // the label of each piece, and whether it stays now (the user's switch, else the automatic
    // cut's): who speaks in it, or on the language path the language it counts as now
    pieceLang: i => {
      if (!S.cutReady) return null;
      const kept = keptPiece(i);
      if (S.mode === 'person') { const w = who(i); return { kept, code: w, label: t('who.tag.' + w), short: t('who.tagS.' + w) }; }
      return { kept, code: kept ? S.keep : other(i) };
    },
    keep: () => S.keep,
    words: () => S.words,
    db: () => S.db,
    pcm: () => S.pcm, // the preview's sound: {rate, data}, 16-bit mono, the voice cleaned up
    // what the preview plays: the very stretches of the final file (frame-aligned), with or
    // without the voice clean-up, and their loudness (LUFS) as they are joined
    cut: () => (S.cutReady && S.pieces ? cut().segs : []),
    voice: () => S.voice,
    loudness: segs => {
      if (!S.voice) measure(S.pcm, true);
      const K = (!S.voice && S.kwRaw) || S.kw;
      return K ? loudness(K, segs) : null;
    },
    // nothing is asked on the timeline (the word review's doubts stay in its text)
    doubts: () => [],
    answer: () => {},
    pieceAt: tm => S.pieces?.find(p => p.s <= tm && tm <= p.e) || null,
    // a tap on a piece's label: it switches between kept and cut
    flip: i => { decide([[{ piece: i }, !keptPiece(i)]]); changed(); },
    splits: () => S.ops.filter(o => o.split != null).map(o => o.split),
    edit: op => { S.ops.push(op); changed(); },
    undo: () => { const op = S.ops.pop(); if (op?.dec) undoDec(op); changed(); },
    canUndo: () => S.ops.length > 0,
  };
}

// ------------------------------------------------------------------------------- the cut

/** The automatic cut: the runs of kept pieces, each edge moved outwards until the kept language's
 *  words are whole (placeEdges: as far as the kept voice reaches, then past the tail of the last
 *  word). It depends on the pieces' languages only, never on the transcript. */
const autoBlocks = () => placeEdges(buildBlocks(S.pieces, keepFlags(), { duration: S.duration }), S.pieces,
  { reach: S.vo?.reach, db: S.db });

/** What stays, as source-time stretches: the automatic cut, with the user's own edits on top; with
 *  the voice clean-up on, a short sound of the other voice at an edge is faded out (quietEdges). */
function blocksNow() {
  const segs = applyEdits(autoBlocks(), S.ops);
  return S.voice ? quietEdges(segs, S.pieces, keepFlags(), { reach: S.vo?.reach, db: S.db }) : segs;
}

/** Output segments for the current state. */
function cut() {
  const segs = timeline(blocksNow(), S.fps);
  return { segs, total: segs.reduce((a, g) => a + g.frames / S.fps, 0) };
}

/** The cut is ready: the voice confirmed (placeWho), or on the language path the languages of the
 *  pieces, the kept one, and the edges placed on them (placeCut; not the transcript). Until then
 *  the review can't be reached, or waits behind the analysis pop-up, and the export step waits
 *  instead of failing. */
const ready = () => (S.mode === 'person' ? !!S.cutReady : !!(S.mode === 'lang' && S.cal && S.cutReady));

/** While the video is made the transcript waits (on a phone for the memory, elsewhere for the
 *  speed), then goes on from the window it had reached. */
function holdWords() {
  if (!S.tjob || S.asrDone) return;
  cancel(S.tjob);
  S.tjob = null;
  S.asrHeld = true;
}
function resumeWords() {
  if (!S.asrHeld || busy) return;
  S.asrHeld = false;
  if (S.mode === 'lang' && S.cutReady && S.wordsLang === S.keep) transcribe(true);
}

// ------------------------------------------------------------------------------- 04 export

// The video comes out in the shape and size it was recorded in: the whole picture, nothing cropped
// or added (it goes on to an editing app anyway, where the shape can change), and at most 1080 px
// on its short side (a phone's own 1080×1920; a 4K video comes out at 1080p, a small one is not made
// bigger).
const ORIG = FORMATS.find(f => f.id === 'orig');
const FRAME = { mode: 'fill', x: 0.5, y: 0.5 };
const SHORT = 1080;
/** The output size: the source's own, with its short side at most SHORT px. */
const outSize = () => outputSize(ORIG, S.src.W, S.src.H, SHORT);
/** The shape's usual name (9:16, 16:9...), if it has one. */
const ratioName = (W, H) => { const f = FORMATS.find(x => x.w && Math.abs(x.w / x.h - W / H) < 0.01); return f ? `${f.w}:${f.h}` : ''; };

/** What a video is made from: the cut's stretches, the way it was cut (the language, or who is
 *  who), the size and the voice option. A video made from anything else is not the cut as it is
 *  now, and is never offered. */
const sigOf = c => {
  const { W, H } = outSize(), how = S.mode === 'person' ? `who:${S.roles?.main}` : S.keep;
  return JSON.stringify([S.file?.name, S.file?.size, how, W, H, S.voice, c.segs.map(g => [g.s, g.e, g.frames, g.qa, g.qb])]);
};
/** The downloaded file's name: the video's own, with what was cut out of it (or the kept
 *  language) after it. */
const outName = () => `${S.file.name.replace(/\.[^.]+$/, '')}_${S.mode === 'person' ? t('who.file') : S.keep.toUpperCase()}.mp4`;
const sigNow = () => (ready() && S.src ? sigOf(cut()) : null);

/** The video made before goes: its address, its file in the site's storage and its player. */
function dropOut() {
  if (!S.out) return;
  const o = S.out;
  S.out = null;
  const v = $('#outVideo');
  v.pause(); v.removeAttribute('src'); v.load();
  $('#dl').removeAttribute('href');
  $('#result').hidden = true;
  $('#dlNote').hidden = true;
  URL.revokeObjectURL(o.url);
  dropOutput(o.name);
}

// Once made, the video is downloaded by itself, once (a video is told apart from another by what it
// was made from, sigOf): back and forth between the steps with nothing changed downloads nothing
// again; an edit makes a new video, and that one is downloaded too (so is the one before, if the
// edit is undone: the newest file is always the one on screen); a new file starts afresh. The button stays, for a second
// copy or a browser that held the download back (Safari on an iPhone always asks first).
let savedSig = null;
function autoSave() {
  if (S.step !== 3 || !S.out || savedSig === S.out.sig) return;
  savedSig = S.out.sig;
  $('#dl').click();
  $('#dlNote').hidden = false;
}

function renderSummary() {
  const wait = !ready();
  $('#waitMake').hidden = !wait;
  const now = S.src && outSize(), r = now && ratioName(now.W, now.H);
  $('#make').hidden = true;
  if (wait) { $('#summary').replaceChildren(); return; }
  const c = cut();
  // nothing kept (no speech in that language, everything cut): say so, instead of a video of nothing
  if (!c.segs.length) { $('#summary').replaceChildren(el('span', {}, t(S.mode === 'person' ? 'err.emptyWho' : 'err.empty'))); return; }
  $('#summary').replaceChildren(
    el('span', {}, el('b', {}, t('summary', { a: mmss(S.src.duration), b: mmss(c.total) }))),
    el('span', {}, S.mode === 'person' ? t('who.summary') : t('lang.' + S.keep)),
    el('span', {}, `${now.W}×${now.H}${r ? ` · ${r}` : ''}`));
  // after a video that failed, it is made again only when asked (or when the cut changes)
  $('#make').hidden = busy || !!S.out || S.failed !== sigOf(c);
}

/** A change of the voice option on the export step: the video made before is not this one. */
function setOpt(o) {
  const was = S.voice;
  Object.assign(S, o);
  $('#voice').checked = S.voice;
  const h = $('#outPrev .op-hint');
  h.dataset.t = S.voice ? 'previewHint' : 'previewHintRaw';
  h.textContent = t(h.dataset.t);
  // the voice clean-up also fades the other voice's short sounds at the edges: the preview follows
  if (S.voice !== was && ready()) editor?.update();
  exportUI();
}

/** The export step, after anything that can change what the video would be made from: a video that
 *  isn't the cut as it is now is taken away (and one being made for it stopped), and the video of
 *  the cut is made by itself. */
let busy = false, job = null, soon = 0;
function exportUI() {
  const s = sigNow();
  if (S.out && S.out.sig !== s) dropOut();
  if (job && job.sig !== s) job.ac.abort();
  if (S.step === 3) renderSummary();
  clearTimeout(soon);
  soon = 0;
  // a moment's wait, so that a quick change of the option doesn't start a video only to stop it
  if (S.step === 3 && s && !S.out && !busy && S.failed !== s && cut().segs.length) {
    making(0);
    soon = setTimeout(() => {
      soon = 0;
      if (S.step === 3 && !S.out && !busy && sigNow() === s) make();
      else { exportUI(); if (!soon) resumeWords(); }
    }, 350);
  } else if (!busy) $('#progress').hidden = true;
  // the video made while the step was left: downloaded now that it is back
  autoSave();
  navUI();
}

/** The bar under the options while the video is made. */
function making(f, extra = '') {
  $('#progress').hidden = false;
  $('#pbar').style.width = pct(f);
  $('#ptxt').textContent = `${t('making')} ${pct(f)} ${extra}`;
}

async function make() {
  if (busy) return;
  if (!ready()) { exportUI(); return; }
  const c = cut();
  if (!c.segs.length) { exportUI(); return; }
  const s = sigOf(c);
  if (S.out?.sig === s) return;
  dropOut();
  busy = true;
  const ac = new AbortController();
  job = { sig: s, ac };
  const stopped = () => Object.assign(new Error('stopped'), { code: 'abort' });
  editor?.free();
  holdWords();
  stayAwake('make', true);
  $('#error').hidden = true;
  $('#make').hidden = true;
  navUI();
  making(0);
  let name = null;
  try {
    const { W, H } = outSize();
    if (!(await canEncode(W, H))) throw Object.assign(new Error('encode'), { code: 'encode' });
    // on a phone the speech model and then ffmpeg give their memory back before the video is encoded
    // (a worker that stops meanwhile has given its memory back all the same)
    if (PHONE) await park().catch(e => { if (e?.code !== 'worker') throw e; });
    const m4a = await masterAudio(S.file, c.segs, { voice: S.voice, onProgress: p => making(p * 0.08) });
    if (PHONE) ffmpegFree();
    if (ac.signal.aborted) throw stopped();
    const r = await render({
      src: S.src, segs: c.segs, W, H, fps: S.fps, frame: FRAME, m4a, signal: ac.signal,
      onProgress: p => making(0.08 + p.f * 0.92, '· ' + t('eta', { s: human(p.eta) })),
    });
    name = r.name;
    // the cut (or the size) changed while it was made: this video is not the one wanted any more
    if (ac.signal.aborted || sigNow() !== s) { dropOutput(name); throw stopped(); }
    tidyOutputs(name);
    making(1);
    const url = URL.createObjectURL(r.blob);
    S.out = { sig: s, url, name, file: outName() };
    S.failed = null;
    $('#outVideo').src = url;
    $('#dl').href = url;
    $('#dl').download = S.out.file;
    $('#result').hidden = false;
    $('#dlNote').hidden = true;
    if (S.step === 3) $('#result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    autoSave();
  } catch (e) {
    if (e?.code !== 'abort') { S.failed = s; fail(e, 'render'); }
  } finally {
    busy = false;
    job = null;
    stayAwake('make', false);
    $('#progress').hidden = true;
    // the video of the cut as it is now, if that is another one; else the transcript goes on
    exportUI();
    if (!soon) resumeWords();
  }
}

// ------------------------------------------------------------------------------- wiring

function wire() {
  // the step name in the top bar only once the rail has scrolled away
  new IntersectionObserver(([e]) => document.body.classList.toggle('past-rail', !e.isIntersecting), { rootMargin: '-60px 0px 0px 0px' }).observe($('#rail'));
  document.querySelectorAll('.ui-lang button').forEach(b => b.addEventListener('click', () => {
    S.ui = b.dataset.ui; localStorage.setItem('te.ui', S.ui); t = makeT(S.ui); applyTexts();
  }));
  const drop = $('#drop'), input = $('#file');
  // (the input forgets the file, so the same one picked again is a new pick)
  input.addEventListener('change', () => { const f = input.files[0]; input.value = ''; onFile(f); });
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); onFile(e.dataTransfer.files[0]); });
  // the doubts: a click (or Enter) on red text opens the pop-up above it
  const live = $('#live');
  const pick = e => { const d = e.target.closest('.doubt'); if (d?._rec) { e.preventDefault(); popRec === d._rec ? closePop() : openPop(d._rec); } };
  live.addEventListener('click', pick);
  live.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') pick(e); });
  document.addEventListener('pointerdown', e => { if (popRec && !e.target.closest('#pop, .doubt')) closePop(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && popRec) closePop(); });
  addEventListener('resize', () => { if (popRec) placePop(popRec.el); });
  // who's who: the samples (played in the tap itself), yes and swap
  $('#whoMain').addEventListener('click', () => playSample('main'));
  $('#whoInterp').addEventListener('click', () => playSample('interp'));
  $('#whoYes').addEventListener('click', () => confirmWho(false));
  $('#whoSwap').addEventListener('click', () => confirmWho(true));
  $('#voice').addEventListener('change', e => setOpt({ voice: e.target.checked }));
  $('#make').addEventListener('click', make);
  $('#again').addEventListener('click', () => { leaving = true; location.reload(); });
  // the bar at the bottom
  $('#navBack').addEventListener('click', () => back());
  $('#navNext').addEventListener('click', () => { const nx = nextStep(); if (nx.ok) nx.run(); });
  // the brand goes to the first step, keeping the video (it used to reload the page, losing it)
  $('.brand').addEventListener('click', e => { if (S.file) { e.preventDefault(); go(0); } });
}

// the analysis pop-up: over who's who while the voices are found ('who'), and on the language path
// over the review until its cut is ready ('cut')
const waiting = () => (S.step === 1 && S.file && !S.mode ? 'who'
  : S.step === 2 && S.mode === 'lang' && S.keep && !ready() ? 'cut' : null);
const finished = kind => (kind === 'who' ? !!S.mode : ready());
progress = createProgress({
  S, t: (k, o) => t(k, o), phone: PHONE, mb: () => MB[PHONE ? 'phone' : S.f16 ? 'webgpu' : 'wasm'], waiting, finished, back,
  // once it has gone: the step's question takes the focus
  done: kind => {
    readyNow();
    const h = kind === 'who' ? (S.mode === 'lang' ? $('#fallback') : $('#whoQ')) : $('#reviewQ');
    h?.focus({ preventScroll: true });
  },
  error: () => ($('#error').hidden ? '' : $('#error').firstChild?.textContent || $('#error').textContent),
});
wire();
history.replaceState({ scr: 0, n: 0 }, '');
applyTexts();
go(0, false);
tidyOutputs(null); // videos made in an earlier visit
S.audioKept = self.caches?.delete(AUDIO_COPY).catch(() => {}) || null; // and the audio of an earlier visit
// the speech model is bigger on WebGPU, which is only used when the GPU has fp16
if (!PHONE) navigator.gpu?.requestAdapter().then(a => { S.f16 = !!a?.features.has('shader-f16'); applyTexts(); }).catch(() => {});
if (!supported()) fail(Object.assign(new Error('browser'), { code: 'browser' }));
// start ffmpeg's download now: it is ready sooner that way. The speech model is not: only the
// language fallback needs it, and its jobs load it themselves
else ffmpegLoad().catch(e => console.warn('ffmpeg', e));
// the finished video pauses too once it is scrolled out of sight
{ const v = $('#outVideo'); pauseHidden([v], () => { if (!v.paused) v.pause(); }); }
window.__te = S; window.__blocks = () => (S.cutReady && S.pieces ? blocksNow() : []); // for tests
