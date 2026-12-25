// Page controller: upload -> languages -> review -> export.
// The analysis runs in the background (the speech model starts loading as soon as the page opens):
// the audio is split into pieces while the user says which languages the video has; then who
// speaks when (voices.js: a piece where the voice changes is split there), the language of each
// piece among those (a clear voice decides it too), and the kept language is transcribed window
// by window.
// While the analysis runs, the review step waits behind a pop-up with its progress (progress.js).
// The review step shows the cut on a timeline of the whole video (editor.js): the original video
// darkens where the cut leaves it out, the edges of what stays can be dragged, and a preview of the
// result plays below. The cut keeps improving while Whisper works through the kept language; the
// user's edits sit on top of it. Whisper's open questions (a phrase whose language is unclear, or a
// word it was unsure of right at a hand-off) are red on the timeline. The output is the video cut
// down to one language, in the shape it was recorded in, with the voice cleaned up; it is made
// again by itself whenever the cut it was made from changes. A bar at the bottom (and the
// browser's own back and forward) moves between the steps without losing anything. The earlier
// word-by-word review of the text is kept for later behind ?review=words (docs/word-review.md).
import { pickLang, makeT } from './i18n.js';
import { FORMATS, outputSize } from './formats.js';
import { calibrate, buildBlocks, refineBlocks, dropRanges, dropSpan, applyEdits, timeline, weakGroups, atHandoff } from './analyze.js';
import { V as VOICE, voiceLangs, wordVoice } from './voices.js';
import { createEditor } from './editor.js';
import { ffmpegLoad, ffmpegFree, audio16k, masterAudio } from './ffmpeg.js';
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
const MB = { webgpu: 322, wasm: 249, phone: 78 }; // speech model download, in MB
const LANGS = ['pt', 'en', 'es'];
const WEAK = 0.4; // words Whisper gave less probability than this are doubtful
const SURE = 0.85; // a piece in doubt whose words all came out this sure is in the kept language
// The review: 'language' asks only what changes the cut. 'words' (?review=words) is the full word
// review, every doubtful word with Whisper's other reading and a field to type the right one; it is
// kept for when the words themselves matter again (captions). See docs/word-review.md.
const WORDS = new URLSearchParams(location.search).get('review') === 'words';

const S = {
  ui: pickLang(), step: 0, max: 0, device: 'wasm',
  file: null, src: null, url: null, fps: 30, clip: null,
  pieces: null, db: null, duration: 0, prepared: false, voP: null, vo: null, voices: null,
  spoken: [], langs: null, probs: null, cal: null,
  keep: null, words: [], wordsLang: null, asrDone: false, asrN: 0, asrK: 0,
  langDec: {}, auto: {}, fixes: {}, doubts: [], ops: [], f16: false,
  threads: 0, audioKept: null, audioCopy: null, // speech worker threads (0: ONNX Runtime's choice); the audio copy
  res: 1080, voice: true, out: null, // out: the video made, {sig, url, name, file}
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
  else if (m.type === 'progress') status(m.stage, m.f);
  else if (m.type === 'words') onWords(m);
  else if (m.type === 'probs') onProbs(m);
  else if (m.type === 'alts') onAlts(m);
  // the voices can only help: their failures are left out, not shown
  else if (m.type === 'error' && !RETRY_ERR.test(m.message || '') && m.req !== 'voice' && m.req !== 'wordvoice') fail(new Error(m.message), m.req);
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
        if (S.modelReady) worker.postMessage({ type: 'load', device: DEVICE, size: SIZE });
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
  if (!worker || parked) return;
  await awake();
  const g = await ask({ type: 'give' }, 'given');
  worker?.terminate();
  worker = null;
  parked = { audio: g.audio, seg: g.seg };
}
/** A fresh worker for the next part of the work (phones only). The short pause gives iOS a moment
 *  to take back the memory of the worker before. */
async function fresh() {
  if (!PHONE) return;
  await park();
  await sleep(250);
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
      if (n > 3 || !again()) { if (again()) fail(e, where); throw e; }
      console.warn(`speech worker: ${e.message} (${where}), try ${n + 1} of 4`);
      const was = [S.stKey, S.stF];
      status('retry');
      if (PHONE && n >= 2) S.threads = 1;
      // a worker that still answers gives its audio back; one that stopped is gone already
      try { await park(); } catch (x) { try { worker?.terminate(); } catch (y) { /* gone */ } worker = null; parked = { lost: true }; }
      await sleep(1500 * n);
      if (!again()) throw e;
      status(...was);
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
  $('#stepnav').setAttribute('aria-label', t('stepsL'));
  $('#rail').setAttribute('aria-label', t('stepsL'));
  rail();
  closePop();
  if (S.step >= 1) renderLangs();
  if (S.step === 2) { renderLive(); editor?.show(); }
  if (S.step === 3) renderSummary();
  status(S.stKey, S.stF);
}

function rail() {
  const r = $('#rail');
  // each step is a button: the ones already reached (and still possible) take you back there
  r.replaceChildren(...t('steps').map((name, i) => {
    const now = i === S.step, open = !now && canGo(i);
    // a step reached before that can't be opened now (its languages are being changed) looks not reached
    return el('li', { class: now ? 'now' : open ? 'done' : '' },
      el('button', { type: 'button', disabled: !now && !open, 'aria-current': now ? 'step' : null, onclick: () => { if (open) go(i); } },
        el('b', {}, String(i + 1).padStart(2, '0')), el('span', {}, name)));
  }));
  // the sticky bar and each step's kicker say where you are. The kickers are marked data-kicker:
  // the timeline's grips carry a data-k of their own (editor.js)
  const names = t('steps'), n = names.length, i = S.step;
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
  document.querySelectorAll('.step').forEach(s => { s.hidden = +s.dataset.step !== i; });
  rail();
  if (i === 1) renderLangs();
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

// The screens, in order: 0 the video, 1 which languages, 1.5 which one stays (the same step), 2 the
// review, 3 the export. Each one shown is an entry in the browser's history (`trail` holds the
// screen of each entry, `n` the one shown), so its back button goes back a screen instead of
// leaving the page, which lost the work.
const H = { n: 0, trail: [0] };
let leaving = false;
const screen = () => (S.step === 1 && S.langs ? 1.5 : S.step);
/** Whether step i can be shown now: it was reached before, and what it needs is still there. */
function canGo(i) {
  if (i === 0) return true;
  if (!S.file || i > S.max) return false;
  return i < 2 || !!(S.keep && S.langs?.includes(S.keep));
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
  if (scr === 1.5 && !S.langs) { if (S.spoken.length) confirmLangs(false); else scr = 1; }
  if (scr === 1 && S.langs) editLangs();
  go(Math.floor(scr), push);
}
/** One screen back: through the browser's history when that is where it leads, so the history
 *  and the page agree. */
function back() {
  const now = screen();
  const to = now === 1.5 ? 1 : now === 2 ? (S.langs ? 1.5 : 1) : Math.max(0, now - 1);
  if (H.n > 0 && H.trail[H.n - 1] === to) history.back();
  else show(to);
}
addEventListener('popstate', e => {
  const st = e.state;
  if (!st || st.scr == null) return;
  H.n = st.n;
  let scr = st.scr;
  // a screen that can't be shown any more (its question was changed since): the nearest before it
  while (scr > 0 && !(canGo(Math.floor(scr)) && (scr !== 1.5 || S.langs || S.spoken.length))) scr = scr === 2 ? 1.5 : scr === 1.5 ? 1 : Math.floor(scr) - 1;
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
    case 1: return S.langs ? { label, ok: canGo(2), run: () => go(2) } : { label, ok: S.spoken.length > 0, run: () => confirmLangs() };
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
  const names = t('steps'), i = S.step;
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
  // the review step says the same in its own line, and the pill would cover its timeline
  if ((!key && !downloading) || S.step === 2) { box.hidden = true; return; }
  // while the speech model downloads, that is the news
  if (downloading && key !== 'ready' && key !== 'waitLang' && key !== 'waitLangs') { key = 'model'; f = S.dl; }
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
  S.voP = null; S.vo = null; S.voices = null;
  // nothing of the video before counts any more: its audio, its languages, its cut and its MP4
  cancel(S.lidJob);
  S.lidJob = null; S.prepared = false; S.pieces = null; S.cal = null; S.probs = null; S.lidLangs = null;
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
  analyze().catch(e => { status(null); fail(e, 'analyze'); });
}

/** Everything that needs no answer from the user: the audio, split into pieces. */
async function analyze() {
  status('ffmpeg', 0);
  await ffmpegLoad((got, total) => status('ffmpeg', total ? got / total : 0));
  status('audio', 0);
  const file = S.file;
  const a16 = await audio16k(file, s => status('audio', s / S.src.duration));
  // on a phone ffmpeg's memory goes back before the speech model needs it (it comes back to make the video)
  if (PHONE) ffmpegFree();
  S.duration = a16.length / 16000;
  await keepAudio(a16);
  let first = a16;
  const P = await retrying('analyze', async () => {
    const a = first || await keptAudio();
    first = null;
    return ask({ type: 'audio', audio: a }, 'pieces', [a.buffer]);
  }, () => S.file === file);
  S.pieces = P.pieces;
  S.db = new Float32Array(P.db);
  S.prepared = true;
  changed();
  if (S.langs) findLangs();
  else status('waitLangs');
}

/** The language of each piece, among the ones the user said the video has. */
async function findLangs() {
  const langs = S.langs.slice(), id = ++jobs;
  cancel(S.lidJob);
  S.lidJob = id; S.lidLangs = langs; S.cal = null; S.probs = null;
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
          if (from) { await fresh(); if (S.lidJob !== id) throw Object.assign(new Error('cancelled'), { code: 'cancelled' }); }
          return ask({ type: 'lid', id, device: DEVICE, size: SIZE, langs, from, to: from + step }, 'lid');
        }, () => S.lidJob === id);
        probs.push(...r.probs);
      }
    } catch (e) { return; }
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
  if (S.step === 2) liveMeta();
  if (S.keep && langs.includes(S.keep)) transcribe();
  else status('waitLang');
}

/** Who speaks when (voices.js), once per video, before the languages: a piece in which the voice
 *  changes with no pause is split there. It can only help: if it fails, the pieces stay as they are
 *  and the languages come from Whisper alone. */
function voicesOnce() {
  S.voP ??= (async () => {
    const file = S.file, id = ++jobs;
    status('voice', 0);
    try {
      let r;
      for (let n = 1; ; n++) {
        try { r = await ask({ type: 'voice', id }, 'voice'); break; } catch (e) {
          // a worker that stopped is started again once; anything else, or a second failure, and the
          // voices are left out
          if (n > 1 || e?.code !== 'worker' || S.file !== file) throw e;
          await sleep(1500);
        }
      }
      if (S.file !== file || !r.vo) return;
      S.pieces = r.vo.pieces;
      S.vo = { info: r.vo.info, voices: r.vo.voices, check: r.vo.check, seconds: r.seconds };
      changed();
    } catch (e) {
      console.warn('voices left out:', e?.message || e);
      // after a worker that stopped, a pause before the next one starts: a phone needs a moment to
      // take back the memory of the ones before (as in retrying)
      if (e?.code === 'worker' && PHONE) await sleep(3000);
    }
  })();
  return S.voP;
}

// ------------------------------------------------------------------------------- 02 languages

/** Two questions on one step: which languages the video has, then which one stays. */
function renderLangs() {
  const second = !!S.langs;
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
  if (changed) { resetText(); if (S.cal) transcribe(); }
  setTimeout(() => go(2), 250);
}

// ------------------------------------------------------------------------------- transcription

/** Whether piece i is in the kept language: the user's decision, else what the transcript settled,
 *  else the detected language. With `withUnsure`, pieces whose language is in doubt count too. */
const keptPiece = (i, withUnsure = false) => S.langDec[i] ?? S.auto[i]
  ?? (S.cal.items[i].lang === S.keep || (withUnsure && S.cal.items[i].unsure));
const keepFlags = (withUnsure = false) => S.pieces.map((p, i) => keptPiece(i, withUnsure));

function resetText() {
  cancel(S.tjob);
  S.tjob = null; S.words = []; S.asrDone = false; S.wordsLang = null; S.asrK = 0; S.asrN = 0;
  S.langDec = {}; S.auto = {}; S.fixes = {}; S.ops = [];
  resetLive();
  changed();
}

async function transcribe() {
  cancel(S.tjob);
  const lang = S.keep, id = ++jobs;
  S.tjob = id; S.wordsLang = lang; S.words = []; S.asrDone = false; S.asrK = 0; S.asrN = 0; S.asrBase = 0;
  S.probsK = 0; S.winBase = []; S.winN = []; S.redo = {};
  S.auto = {};
  S.tflags = keepFlags(true);
  S.tblocks = buildBlocks(S.pieces, S.tflags, { duration: S.duration });
  // pieces whose language is itself in doubt get one question for the whole piece
  S.unsure = S.pieces.map((p, i) => S.tflags[i] && S.cal.langs.length > 1 && !!S.cal.items[i].unsure);
  // and a piece whose language the voices decided counts as answered: its words aren't asked about
  // either (a word is too short for its voice to tell who said it, so the voices can't answer those)
  const byVoice = new Set(S.voices?.on ? S.voices.changed : []);
  S.skip = S.pieces.filter((p, i) => S.unsure[i] || (byVoice.has(i) && S.tflags[i])).map(p => [p.s, p.e]);
  resetLive();
  changed();
  status('asr', 0);
  try {
    // on phones one window per worker (a fresh one before the first, after the language step)
    const msg = { type: 'transcribe', id, device: DEVICE, size: SIZE, lang, thr: WEAK, skip: S.skip, alts: WORDS, blocks: S.tblocks.map(b => ({ s: b.s, e: b.e })) };
    let k0 = 0, base = 0;
    for (;;) {
      const r = await retrying('transcribe', async n => {
        if (PHONE) { await fresh(); if (S.tjob !== id) throw Object.assign(new Error('cancelled'), { code: 'cancelled' }); }
        // after a stop, from the first window whose scores haven't come (if its words have, they
        // stay as they are: see onWords)
        if (n > 1) { k0 = S.probsK; base = S.winBase[k0] ?? S.asrBase; if (S.asrN && k0 >= S.asrN) return { next: null }; }
        return ask({ ...msg, k0, k1: PHONE ? k0 + 1 : undefined, base }, 'transcribed');
      }, () => S.tjob === id);
      if (r.next == null) break;
      k0 = r.next; base = r.base;
    }
  } catch (e) { return; }
  if (S.tjob !== id) return;
  await checkWords(id);
  if (S.tjob !== id) return;
  S.asrDone = true;
  changed();
  stayAwake('analysis', false);
  status('ready');
  moveCaret();
  if (S.step === 2) liveMeta();
  if (S.step === 3) renderSummary();
}

/** The doubtful words at a hand-off that are long enough for their voice to say who said them
 *  (VOICE.WORD seconds): where it is clearly the voice of the kept language, the question goes (an
 *  unanswered one keeps its words, so nothing else changes). It can only help: a failure leaves
 *  the questions as they are. */
async function checkWords(id) {
  if (!S.voices?.on || !S.vo) return;
  const recs = S.doubts.filter(d => d.kind === 'edge' && d.keep == null && S.words[d.to].e - S.words[d.from].s >= VOICE.WORD);
  if (!recs.length) return;
  const spans = recs.map(d => {
    let s = S.words[d.from].s, e = S.words[d.to].e;
    if (e - s < VOICE.MIN) { const m = (s + e) / 2; s = m - VOICE.MIN / 2; e = m + VOICE.MIN / 2; }
    return [Math.max(0, s), Math.min(S.duration, e)];
  });
  try {
    const r = await ask({ type: 'wordvoice', id, spans }, 'wordvoice');
    if (S.tjob !== id) return;
    recs.forEach((d, j) => { if (d.keep == null && wordVoice(r.prints[j], S.keep, S.vo.voices, S.voices.names)) dropDoubt(d); });
    S.voices.words = recs.length;
    liveMeta();
    changed();
  } catch (e) {
    if (e?.code !== 'cancelled') console.warn('word voices left out:', e?.message || e);
  }
}

// ------------------------------------------------------------------------------- 03 live text

const L = { paras: [], langEl: new Map(), wordEl: [], winTo: [], caret: null };

function resetLive() {
  closePop();
  S.doubts = [];
  L.paras = []; L.langEl = new Map(); L.wordEl = []; L.winTo = [];
  L.caret = el('span', { class: 'caret', 'aria-hidden': 'true' });
  $('#live').replaceChildren(el('div', { class: 'live-empty', 'aria-hidden': 'true' }, el('i'), el('i'), el('i')));
  liveMeta();
}

function renderLive() {
  $('#textHint').textContent = t(WORDS ? 'textHintWords' : 'reviewHint', { lang: t('lang.' + (S.keep || 'pt')) });
  liveMeta();
}

const openDoubts = () => S.doubts.filter(d => (d.kind === 'word' ? d.fixed == null : d.kind === 'edge' ? d.keep == null : S.langDec[d.piece] == null)).length;

/** The line above the timeline: the voices, and how many doubts are open. (What the analysis is
 *  doing is in the pop-up over the step until it is done.) */
function liveMeta() {
  const box = $('#liveBar');
  if (!box) return;
  const n = openDoubts();
  box.replaceChildren(...[
    S.voices?.on ? el('span', { class: 'voices', title: t('voicesTip') }, t('voicesOn', { n: S.cal.langs.length })) : null,
    S.doubts.length || S.asrDone ? el(n && !WORDS ? 'button' : 'span', { class: `count${n ? '' : ' none'}`, type: n && !WORDS ? 'button' : null, onclick: n && !WORDS ? () => editor?.nextDoubt() : null },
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

/** The span holding a piece whose language is in doubt: it turns red (one question for the whole
 *  piece) once its words are scored, unless Whisper was sure of them. */
function pieceSpan(pi, host) {
  let d = L.langEl.get(pi);
  if (!d) {
    d = el('span', { class: 'piece' });
    appendInline(host, d);
    L.langEl.set(pi, d);
  }
  return d;
}

/** Settles the pieces in doubt that the scored words can answer, and marks the rest red. */
function settlePieces(to) {
  S.pieces.forEach((p, pi) => {
    if (!S.unsure[pi] || p.s >= to || S.auto[pi] != null || L.langEl.get(pi)?._rec) return;
    const ws = S.words.filter(w => w && w.piece === pi && w.p != null);
    // nothing heard in the kept language: not that language
    if (!ws.length) { S.auto[pi] = false; return; }
    const mean = Math.exp(ws.reduce((a, w) => a + Math.log(Math.max(w.p, 1e-4)), 0) / ws.length);
    if (ws.length >= 2 && mean >= SURE) { S.auto[pi] = true; return; }
    const d = L.langEl.get(pi);
    if (!d) return;
    d.classList.add('doubt');
    d.setAttribute('role', 'button');
    d.tabIndex = 0;
    d._rec = { kind: 'lang', piece: pi, el: d };
    S.doubts.push(d._rec);
  });
}

function onWords(m) {
  if (m.id !== S.tjob) return;
  // a window run again after its worker stopped: its words are on the page already, and its scores
  // are used only if Whisper heard the same number of words again
  if (m.k < S.asrK) { S.redo[m.k] = m.words.length === S.winN[m.k]; return; }
  S.asrK = m.k + 1; S.asrN = m.n; S.asrBase = m.base + m.words.length;
  S.winBase[m.k] = m.base; S.winN[m.k] = m.words.length;
  status('asr', (m.k + 1) / m.n);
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
    appendInline(S.unsure[w.piece] ? pieceSpan(w.piece, host) : host, span);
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
  settlePieces(L.winTo[m.k] ?? Infinity);
  for (const g of weakGroups(ws, WEAK, S.skip)) {
    const G = { from: m.base + g.from, to: m.base + g.to, wi: m.base + g.wi };
    // the word review marks every doubtful word; otherwise a doubtful word only matters where the
    // speech before it and after it are in different languages (between two words of one language
    // it cannot change the cut), and there the question is keep or cut
    if (WORDS) wrapDoubt(G, 'word');
    else if (atHandoff(G, S.words, S.pieces.length, i => keptPiece(i))) wrapDoubt(G, 'edge');
  }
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
      el('h4', {}, rec.kind === 'word' ? t('whichRight') : t('langCard', { lang: t('lang.' + S.keep) })),
      el('button', { class: 'linkbtn', type: 'button', onclick: () => playClip(rec) }, '↺ ' + t('listen'))),
    el('button', { class: 'x', type: 'button', 'aria-label': t('close'), onclick: closePop }, '×'));
  let body;
  if (rec.kind !== 'word') {
    const now = rec.kind === 'edge' ? rec.keep : S.langDec[rec.piece];
    body = [el('div', { class: 'choices' },
      el('button', { class: `opt${now === true ? ' on' : ''}`, type: 'button', onclick: () => resolveKeep(rec, true) }, t('keep')),
      el('button', { class: `opt${now === false ? ' on' : ''}`, type: 'button', onclick: () => resolveKeep(rec, false) }, t('cut')))];
  } else {
    // the two likeliest readings: what Whisper heard, and its best other guess
    const opts = [rec.heard, ...(rec.alts || []).slice(0, 1)];
    const input = el('input', { value: rec.fixed ?? '', placeholder: t('typeIt'), spellcheck: 'true', autocomplete: 'off', enterkeyhint: 'done' });
    body = [
      el('div', { class: 'choices' }, opts.map(o => el('button', { class: `opt${(rec.fixed ?? null) === o ? ' on' : ''}`, type: 'button', onclick: () => resolveWord(rec, o) }, o)),
        rec.alts ? null : el('span', { class: 'small looking' }, t('looking'))),
      el('form', { class: 'fix', onsubmit: e => { e.preventDefault(); resolveWord(rec, input.value); } }, input, el('button', { class: 'btn primary sm', type: 'submit' }, 'OK')),
    ];
  }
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
  // a word at a hand-off is played with a second either side, so both voices are heard
  const [a, b] = rec.kind === 'lang' ? [S.pieces[rec.piece].s - 0.25, S.pieces[rec.piece].e + 0.25]
    : rec.kind === 'edge' ? [S.words[rec.from].s - 1, S.words[rec.to].e + 1]
      : [S.words[rec.from].s - 0.8, S.words[rec.to].e + 0.5];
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

/** Keep or cut: a whole piece whose language is in doubt, or words at a hand-off. */
// Every change the user makes on the review step goes into S.ops, which Undo takes back one at a
// time: the editor's {keep, s, e} stretches and {split} points, and {dec} for answers to Whisper's
// questions and pieces switched on the timeline (a list of what each changed, and from what).
const spanOf = d => (d.kind === 'lang' ? S.pieces[d.piece] : { s: S.words[d.from].s, e: S.words[d.to].e });
const isOpen = d => (d.kind === 'edge' ? d.keep == null : S.langDec[d.piece] == null);
const markRec = (rec, keep) => { rec?.el?.classList.toggle('ok', keep === true); rec?.el?.classList.toggle('cut', keep === false); };
const langRec = i => S.doubts.find(d => d.kind === 'lang' && d.piece === i);
/** Keep (true) or cut (false) for questions ({rec}) or pieces ({piece}), as one step to undo. */
function decide(list) {
  const op = { dec: [] };
  for (const [x, keep] of list) {
    if (x.rec?.kind === 'edge') {
      op.dec.push({ rec: x.rec, was: x.rec.keep });
      x.rec.keep = keep;
      markRec(x.rec, keep);
    } else {
      const i = x.rec ? x.rec.piece : x.piece;
      op.dec.push({ piece: i, was: S.langDec[i] });
      S.langDec[i] = keep;
      markRec(langRec(i), keep);
    }
  }
  S.ops.push(op);
}
function undoDec(op) {
  for (const d of [...op.dec].reverse()) {
    if (d.rec) { d.rec.keep = d.was; markRec(d.rec, d.was); }
    else {
      if (d.was == null) delete S.langDec[d.piece]; else S.langDec[d.piece] = d.was;
      markRec(langRec(d.piece), d.was);
    }
  }
}
/** The answer to one of Whisper's questions. Other open questions on the same moment (a piece and
 *  a word in it) get the same answer: it is the same question. */
function resolveKeep(rec, keep) {
  const a = spanOf(rec);
  const same = S.doubts.filter(d => d !== rec && d.kind !== 'word' && isOpen(d) && (b => b.s < a.e && b.e > a.s)(spanOf(d)));
  decide([rec, ...same].map(d => [{ rec: d }, keep]));
  closePop();
  liveMeta();
  changed();
}

// ------------------------------------------------------------------------------- the editor

let editor = null;
const changed = () => editor?.update();

/** What the review step's editor reads, and how it gives back the user's answers and edits. */
function editorApi() {
  const other = i => S.cal.items[i].lang !== S.keep ? S.cal.items[i].lang : (S.cal.langs.find(l => l !== S.keep) || S.cal.items[i].lang);
  return {
    t: (k, o) => t(k, o),
    editable: () => !!(S.cal && S.keep && S.pieces),
    segments: () => (S.cal && S.keep && S.pieces ? blocksNow() : []),
    pieces: () => S.pieces || [],
    // the language each piece counts as now: the user's answer, else Whisper's
    pieceLang: i => {
      if (!S.cal || !S.keep) return null;
      const kept = keptPiece(i);
      return { kept, code: kept ? S.keep : other(i) };
    },
    keep: () => S.keep,
    words: () => S.words,
    db: () => S.db,
    // Whisper's questions on the timeline; the word review's own (kind 'word') stay in the text
    doubts: () => S.doubts.filter(d => d.kind !== 'word').map(d => (d.kind === 'lang'
      ? { rec: d, s: S.pieces[d.piece].s, e: S.pieces[d.piece].e, open: S.langDec[d.piece] == null }
      : { rec: d, s: S.words[d.from].s, e: S.words[d.to].e, open: d.keep == null })),
    answer: (rec, keep) => resolveKeep(rec, keep),
    pieceAt: tm => S.pieces?.find(p => p.s <= tm && tm <= p.e) || null,
    // a tap on a piece's language: it switches between kept and cut
    flip: i => { decide([[{ piece: i }, !keptPiece(i)]]); liveMeta(); changed(); },
    splits: () => S.ops.filter(o => o.split != null).map(o => o.split),
    edit: op => { S.ops.push(op); changed(); },
    undo: () => { const op = S.ops.pop(); if (op?.dec) { undoDec(op); liveMeta(); } changed(); },
    canUndo: () => S.ops.length > 0,
  };
}

// ------------------------------------------------------------------------------- the cut

/** What stays, as source-time stretches. The automatic cut: words the user cut at a hand-off come
 *  out, and the word timings move each hand-off to the quietest moment between the two voices.
 *  Then the user's own edits on the timeline, on top. */
function blocksNow() {
  const drop = S.doubts.filter(d => d.kind === 'edge' && d.keep === false);
  const gone = new Set(drop.flatMap(d => Array.from({ length: d.to - d.from + 1 }, (x, k) => d.from + k)));
  const auto = refineBlocks(dropRanges(buildBlocks(S.pieces, keepFlags(false), { duration: S.duration }),
    drop.map(d => dropSpan(S.words, d.from, d.to, S.tblocks, S.db))), S.words.filter((w, i) => w && !gone.has(i)), S.db);
  return applyEdits(auto, S.ops);
}

/** Output segments for the current state. */
function cut() {
  const segs = timeline(blocksNow(), S.fps);
  return { segs, total: segs.reduce((a, g) => a + g.frames / S.fps, 0) };
}

/** The cut is ready: the language map, and the edges placed on it (here, once the kept language's
 *  word timings are in; where the page sets S.cutReady, that says). Until then the review waits
 *  behind the analysis pop-up and the export step waits instead of failing. */
const cutReady = () => !!S.cal && (S.cutReady ?? (S.asrDone && S.wordsLang === S.keep));
const ready = cutReady;

// ------------------------------------------------------------------------------- 04 export

// The video comes out in the shape it was recorded in: the whole picture, nothing cropped or added
// (it goes on to an editing app anyway, where the shape can change). Only the size can be smaller.
const ORIG = FORMATS.find(f => f.id === 'orig');
const FRAME = { mode: 'fill', x: 0.5, y: 0.5 };
/** The output size at a resolution: the source's own, with its short side at most `res` px. */
const outSize = res => outputSize(ORIG, S.src.W, S.src.H, res);
/** The shape's usual name (9:16, 16:9...), if it has one. */
const ratioName = (W, H) => { const f = FORMATS.find(x => x.w && Math.abs(x.w / x.h - W / H) < 0.01); return f ? `${f.w}:${f.h}` : ''; };
/** The resolutions to offer: 1080p and 720p, as the source's own shape, once each (a small source
 *  is not made bigger, so both can be its own size). */
const resOpts = () => [1080, 720].map(r => ({ r, ...outSize(r) })).filter((o, i, a) => a.findIndex(x => x.W === o.W && x.H === o.H) === i);

/** What a video is made from: the cut's stretches, the language, the size and the voice option. A
 *  video made from anything else is not the cut as it is now, and is never offered. */
const sigOf = c => { const { W, H } = outSize(S.res); return JSON.stringify([S.file?.name, S.file?.size, S.keep, W, H, S.voice, c.segs.map(g => [g.s, g.e, g.frames])]); };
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
  URL.revokeObjectURL(o.url);
  dropOutput(o.name);
}

function renderSummary() {
  const wait = !ready();
  $('#waitMake').hidden = !wait;
  const opts = S.src ? resOpts() : [];
  if (opts.length && !opts.some(o => o.r === S.res)) S.res = opts[0].r;
  $('#res').replaceChildren(...opts.map(o => el('button', { type: 'button', class: o.r === S.res ? 'on' : '', 'aria-pressed': String(o.r === S.res), onclick: () => setOpt({ res: o.r }) }, `${o.W}×${o.H}`)));
  const now = S.src && outSize(S.res), r = now && ratioName(now.W, now.H);
  $('#shape').textContent = t('shape', { r: r ? ` (${r})` : '' });
  $('#make').hidden = true;
  if (wait) { $('#summary').replaceChildren(); return; }
  const c = cut();
  // nothing kept (no speech in that language): say so, instead of a video of nothing
  if (!c.segs.length) { $('#summary').replaceChildren(el('span', {}, t('err.empty'))); return; }
  $('#summary').replaceChildren(
    el('span', {}, el('b', {}, t('summary', { a: mmss(S.src.duration), b: mmss(c.total) }))),
    el('span', {}, t('lang.' + S.keep)),
    el('span', {}, `${now.W}×${now.H}`));
  // after a video that failed, it is made again only when asked (or when the cut changes)
  $('#make').hidden = busy || !!S.out || S.failed !== sigOf(c);
}

/** A change of size or voice option on the export step: the video made before is not this one. */
function setOpt(o) {
  Object.assign(S, o);
  $('#voice').checked = S.voice;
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
  // a moment's wait, so that a quick change of size doesn't start a video only to stop it
  if (S.step === 3 && s && !S.out && !busy && S.failed !== s && cut().segs.length) {
    making(0);
    soon = setTimeout(() => { if (S.step === 3 && !S.out && !busy && sigNow() === s) make(); else exportUI(); }, 350);
  } else if (!busy) $('#progress').hidden = true;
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
  stayAwake('make', true);
  $('#error').hidden = true;
  $('#make').hidden = true;
  navUI();
  making(0);
  let name = null;
  try {
    const { W, H } = outSize(S.res);
    if (!(await canEncode(W, H))) throw Object.assign(new Error('encode'), { code: 'encode' });
    // on a phone the speech model and then ffmpeg give their memory back before the video is encoded
    if (PHONE) await park();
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
    S.out = { sig: s, url, name, file: `${S.file.name.replace(/\.[^.]+$/, '')}_${S.keep.toUpperCase()}.mp4` };
    S.failed = null;
    $('#outVideo').src = url;
    $('#dl').href = url;
    $('#dl').download = S.out.file;
    $('#result').hidden = false;
    if (S.step === 3) $('#result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    if (e?.code !== 'abort') { S.failed = s; fail(e, 'render'); }
  } finally {
    busy = false;
    job = null;
    stayAwake('make', false);
    $('#progress').hidden = true;
    // and the video of the cut as it is now, if that is another one
    exportUI();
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
  input.addEventListener('change', () => onFile(input.files[0]));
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
  $('#voice').addEventListener('change', e => setOpt({ voice: e.target.checked }));
  $('#make').addEventListener('click', make);
  $('#again').addEventListener('click', () => { leaving = true; location.reload(); });
  // the bar at the bottom
  $('#navBack').addEventListener('click', () => back());
  $('#navNext').addEventListener('click', () => { const nx = nextStep(); if (nx.ok) nx.run(); });
  // the brand goes to the first step, keeping the video (it used to reload the page, losing it)
  $('.brand').addEventListener('click', e => { if (S.file) { e.preventDefault(); go(0); } });
}

// the word review shows the text, with its own title, above the editor
if (WORDS) { $('#live').hidden = false; $('#reviewQ').dataset.t = 'textQ'; }
progress = createProgress({
  S, t: (k, o) => t(k, o), phone: PHONE, mb: () => MB[PHONE ? 'phone' : S.f16 ? 'webgpu' : 'wasm'], ready, back, done: readyNow,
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
else {
  // start the downloads now: the model (once per browser) and ffmpeg are ready sooner that way
  send({ type: 'load', device: DEVICE, size: SIZE }).catch(e => console.warn('speech', e));
  ffmpegLoad().catch(e => console.warn('ffmpeg', e));
}
window.__te = S; window.__blocks = () => (S.cal && S.keep && S.pieces ? blocksNow() : []); // for tests
