// Page controller: upload -> language -> format -> review -> export.
// The analysis (audio, language of each piece, word timings) runs in the background from the moment
// a file is chosen, so by the time the user has picked the language and the format most of it is done.
// The output is the video cut down to one language, with the voice cleaned up: no captions, no grade.
import { pickLang, makeT } from './i18n.js';
import { FORMATS, outputSize } from './formats.js';
import { calibrate, buildBlocks, refineBlocks, timeline, reviewItems } from './analyze.js';
import { ffmpegLoad, audio16k, masterAudio } from './ffmpeg.js';
import { openVideo, grabFrames, render, still, outFps, canEncode } from './render.js';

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
const MB = { precise: { webgpu: 322, wasm: 249 }, fast: { webgpu: 110, wasm: 77 } };
const LANGS = ['pt', 'en', 'es'];

const S = {
  ui: pickLang(), step: 0, max: 0, quality: 'precise', device: 'wasm',
  file: null, src: null, url: null, fps: 30, thumbs: [],
  pieces: null, db: null, duration: 0, probs: null, cal: null,
  keep: null, words: [], wordsLang: null, asrDone: false, asrN: 0, asrK: 0,
  langDec: {}, review: null, reviewAt: 0, f16: false,
  fmt: '9x16', fit: 'fill', pan: 0.5,
  res: 1080, voice: true, out: null,
};
let t = makeT(S.ui);

// ------------------------------------------------------------------------------- speech worker

const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
const waits = [];
worker.onmessage = ({ data: m }) => {
  if (m.type === 'download') { S.dl = m.total ? m.loaded / m.total : 0; status(S.stKey, S.stF); }
  else if (m.type === 'model') { S.device = m.device; S.dl = 1; S.modelReady = true; status(S.stKey, S.stF); }
  else if (m.type === 'progress') status(m.stage, m.f);
  else if (m.type === 'words') onWords(m);
  else if (m.type === 'error') fail(new Error(m.message), m.req);
  for (let i = waits.length - 1; i >= 0; i--) {
    const w = waits[i];
    if (m.type === 'error' && w.req === m.req) { w.rej(new Error(m.message)); waits.splice(i, 1); }
    else if (w.type === m.type && (w.id == null || w.id === m.id)) { w.res(m); waits.splice(i, 1); }
  }
};
// the worker itself stopped (on a phone, most likely out of memory): say so instead of waiting forever
let workerErr = null;
worker.onerror = e => {
  e.preventDefault?.();
  const err = workerErr = Object.assign(new Error(e.message || 'worker'), { code: 'worker' });
  waits.splice(0).forEach(w => w.rej(err));
  status(null);
  fail(err, 'worker');
};
const ask = (msg, until, transfer) => new Promise((res, rej) => {
  if (workerErr) { rej(workerErr); return; }
  waits.push({ type: until, id: msg.id, req: msg.type, res, rej });
  worker.postMessage(msg, transfer || []);
});
let jobs = 0;

// ------------------------------------------------------------------------------- texts

function applyTexts() {
  document.documentElement.lang = { pt: 'pt-BR', en: 'en', es: 'es' }[S.ui];
  document.querySelectorAll('[data-t]').forEach(e => { e.textContent = t(e.dataset.t); });
  document.querySelectorAll('.ui-lang button').forEach(b => b.classList.toggle('on', b.dataset.ui === S.ui));
  $('#notes').replaceChildren(...t('notes').map(n => el('li', {}, n)));
  $('#modeHint').textContent = t('modeHint', { mb: MB[S.quality][S.f16 ? 'webgpu' : 'wasm'] });
  rail();
  if (S.step >= 1) renderLangs();
  if (S.step >= 2) renderFormats();
  if (S.step === 3) renderReview();
  if (S.step === 4) renderSummary();
  status(S.stKey, S.stF);
}

function rail() {
  const r = $('#rail');
  r.replaceChildren(...t('steps').map((name, i) => el('li', {
    class: i === S.step ? 'now' : i <= S.max ? 'done' : '',
    onclick: () => { if (i <= S.max && i !== S.step) go(i); },
  }, el('b', {}, String(i + 1).padStart(2, '0')), name)));
  // the sticky bar and each step's kicker say where you are
  const names = t('steps'), n = names.length, i = S.step;
  const k = () => [t('stepK', { i: i + 1, n }) + ' · ', el('b', {}, names[i])];
  $('#where').replaceChildren(...(i ? k() : []));
  document.querySelectorAll('.step [data-k]').forEach(e => e.replaceChildren(...k()));
  $('#prog').style.transform = `scaleX(${i / (n - 1)})`;
}

function go(i) {
  S.step = i;
  S.max = Math.max(S.max, i);
  document.querySelectorAll('.step').forEach(s => { s.hidden = +s.dataset.step !== i; });
  rail();
  if (i === 1) renderLangs();
  if (i === 2) renderFormats();
  if (i === 3) renderReview();
  if (i === 4) renderSummary();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

let hideTimer = 0;
function status(key, f) {
  S.stKey = key; S.stF = f;
  const box = $('#status');
  if (!key) { box.hidden = true; return; }
  // while the speech model downloads, that is the news
  if (S.dl != null && S.dl < 1 && key !== 'ready' && key !== 'waitLang') { key = 'model'; f = S.dl; }
  // downloaded (or cached) but still starting up: on a phone this can take a while
  else if (key === 'lid' && !S.modelReady) { key = 'modelInit'; f = null; }
  box.hidden = false;
  box.classList.toggle('ready', key === 'ready');
  $('#statusTxt').textContent = t('st.' + key, { p: f != null ? pct(f) : '' });
  $('#statusBar').style.width = key === 'ready' ? '100%' : f != null ? pct(f) : '15%';
  clearTimeout(hideTimer);
  if (key === 'ready') hideTimer = setTimeout(() => { if (S.stKey === 'ready') box.hidden = true; }, 5000);
}

function fail(e, where) {
  console.error(where || '', e);
  const code = e?.code;
  const msg = code === 'codec' ? t('err.codec', { c: e.codec || '?' })
    : code && t('err.' + code) !== 'err.' + code ? t('err.' + code)
      : t('err.generic', { m: e?.message || String(e) });
  const box = $('#error');
  box.textContent = msg;
  box.hidden = false;
  // on a phone the message sits below the step; bring it into view
  requestAnimationFrame(() => box.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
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
  try {
    S.src = await openVideo(file);
  } catch (e) { fail(e); return; }
  if (!S.src.hasAudio) { fail(Object.assign(new Error('no audio'), { code: 'noaudio' })); return; }
  S.url = URL.createObjectURL(file);
  S.fps = outFps(S.src.fps);
  $('#filecard').replaceChildren(
    el('span', {}, el('b', {}, file.name)),
    el('span', {}, mmss(S.src.duration)),
    el('span', {}, `${S.src.W}×${S.src.H}`),
    el('span', {}, `${(file.size / 1048576).toFixed(0)} MB`));
  go(1);
  // a few frames for the format previews, spread over the video
  grabFrames(S.src, [0.15, 0.35, 0.55, 0.75].map(f => f * S.src.duration), 960)
    .then(f => { S.thumbs = f.filter(Boolean); if (S.step === 2) renderFormats(); })
    .catch(e => console.warn('thumbs', e));
  analyze().catch(e => { status(null); fail(e, 'analyze'); });
}

async function analyze() {
  status('ffmpeg', 0);
  worker.postMessage({ type: 'load', quality: S.quality, device: 'auto' });
  await ffmpegLoad((got, total) => status('ffmpeg', total ? got / total : 0));
  status('audio', 0);
  const a16 = await audio16k(S.file, s => status('audio', s / S.src.duration));
  S.duration = a16.length / 16000;
  const P = await ask({ type: 'audio', audio: a16 }, 'pieces', [a16.buffer]);
  S.pieces = P.pieces;
  S.db = new Float32Array(P.db);
  status('lid', 0);
  const L = await ask({ type: 'lid', quality: S.quality, device: 'auto', langs: LANGS }, 'lid');
  S.probs = L.probs;
  S.cal = calibrate(S.pieces, S.probs, LANGS);
  if (S.step === 1) renderLangs();
  if (S.keep) transcribe();
  else status('waitLang');
}

// ------------------------------------------------------------------------------- 02 language

function renderLangs() {
  const share = S.cal?.time || S.cal?.share || {};
  const present = S.cal?.langs || [];
  $('#langs').replaceChildren(...LANGS.map(l => el('button', {
    class: `lang${S.keep === l ? ' on' : ''}${S.cal && !present.includes(l) ? ' absent' : ''}`,
    onclick: () => pickKeep(l),
  }, el('span', { class: 'code' }, l.toUpperCase()), el('span', { class: 'nm' }, t('lang.' + l)),
  el('span', {}, el('div', { class: 'meter' }, el('i', { style: `width:${pct(share[l] || 0)}` })),
    el('div', { class: 'pct' }, S.cal ? t('share', { p: Math.round((share[l] || 0) * 100) }) : '')))));
  const n = $('#langNotice');
  n.hidden = true;
  if (S.cal && S.keep) {
    if (!present.includes(S.keep)) { n.textContent = t('notFound', { lang: t('lang.' + S.keep) }); n.hidden = false; }
    else if (present.length === 1) { n.textContent = t('single', { lang: t('lang.' + S.keep) }); n.hidden = false; }
  }
}

function pickKeep(l) {
  const changed = S.keep !== l;
  S.keep = l;
  renderLangs();
  if (S.cal && !S.cal.langs.includes(l)) return;
  if (changed) { S.words = []; S.asrDone = false; S.review = null; S.reviewAt = 0; S.langDec = {}; }
  if (S.cal && changed) transcribe();
  setTimeout(() => go(2), 250);
}

// ------------------------------------------------------------------------------- transcription

/** Keep flags per piece: the user's decision, else the detected language. */
const keepFlags = (withUnsure = false) => S.pieces.map((p, i) => S.langDec[i] ?? (S.cal.items[i].lang === S.keep || (withUnsure && S.cal.items[i].unsure)));

async function transcribe() {
  const lang = S.keep, id = ++jobs;
  S.job = id; S.wordsLang = lang; S.words = []; S.asrDone = false; S.asrK = 0; S.asrN = 0;
  const blocks = buildBlocks(S.pieces, keepFlags(true), { duration: S.duration });
  status('asr', 0);
  await ask({ type: 'transcribe', id, quality: S.quality, device: 'auto', lang, blocks: blocks.map(b => ({ s: b.s, e: b.e })) }, 'transcribed');
  if (S.job !== id) return;
  S.asrDone = true;
  S.review = reviewItems(S.pieces, S.cal);
  status('ready');
  if (S.step === 4) renderSummary();
  if (S.step === 3) renderReview();
}

function onWords(m) {
  if (m.id !== S.job) return;
  S.words.push(...m.words);
  S.asrK = m.k + 1; S.asrN = m.n;
  status('asr', (m.k + 1) / m.n);
}

// ------------------------------------------------------------------------------- the cut

/** Output segments for the current state. The word timings move each hand-off to the other
 *  language to the quietest moment between the two voices. */
function cut() {
  const blocks = refineBlocks(buildBlocks(S.pieces, keepFlags(false), { duration: S.duration }), S.words, S.db);
  const segs = timeline(blocks, S.fps);
  return { segs, total: segs.reduce((a, g) => a + g.frames / S.fps, 0) };
}

const fmtObj = () => FORMATS.find(f => f.id === S.fmt);

/** The cut needs the language map and the word timings of the chosen language; until both are in,
 *  the export step waits instead of failing. */
const ready = () => !!(S.cal && S.asrDone && S.wordsLang === S.keep);
const frameOpt = () => ({ mode: S.fit, x: S.pan, y: 0.5 });

// ------------------------------------------------------------------------------- 03 format

function drawStill(canvas, img, W, H) {
  canvas.width = W; canvas.height = H;
  canvas.getContext('2d').drawImage(still(img, { W, H, frame: frameOpt() }), 0, 0);
}

function renderFormats() {
  const img = S.thumbs[1] || S.thumbs[0];
  $('#formats').replaceChildren(...FORMATS.map(f => {
    const cv = el('canvas');
    const b = el('button', { class: `fmt${S.fmt === f.id ? ' on' : ''}`, onclick: () => { S.fmt = f.id; renderFormats(); } },
      el('div', { class: 'box' }, cv), el('span', { class: 'r' }, f.id === 'orig' ? 'ORIG' : `${f.w}:${f.h}`), el('span', { class: 'u' }, f.use[S.ui]));
    if (img) {
      const { W, H } = outputSize(f, S.src.W, S.src.H, 200);
      const k = 200 / Math.max(W, H); // drawn at 2x, shown at up to 100 px
      drawStill(cv, img, Math.round(W * k) || 1, Math.round(H * k) || 1);
    }
    return b;
  }));
  document.querySelectorAll('#fit button').forEach(b => b.classList.toggle('on', b.dataset.fit === S.fit));
  const f = fmtObj();
  const { W, H } = outputSize(f, S.src.W, S.src.H, 400);
  $('#panWrap').hidden = S.fit !== 'fill' || Math.abs(W / H - S.src.W / S.src.H) < 0.02;
  $('#pan').value = S.pan;
  if (img) drawStill($('#fmtPreview'), img, W, H);
  const o = outputSize(f, S.src.W, S.src.H, 1080);
  $('#fmtSize').textContent = `${f.id === 'orig' ? 'ORIG' : `${f.w}:${f.h}`} · ${o.W}×${o.H}`;
}

// ------------------------------------------------------------------------------- 04 review

const reviewList = () => S.review || [];

let player = null;
function renderReview() {
  const box = $('#review');
  if (!S.asrDone || !S.review) {
    box.replaceChildren(el('div', { class: 'done-note wait' }, t('st.asr', { p: S.asrN ? `${S.asrK}/${S.asrN}` : '' })));
    return;
  }
  const items = reviewList();
  if (S.reviewAt >= items.length) {
    box.replaceChildren(el('div', { class: 'done-note' }, t('nothing')));
    player?.pause();
    return;
  }
  const it = items[S.reviewAt];
  const next = () => { S.reviewAt++; renderReview(); };
  const video = el('video', { playsinline: true, preload: 'auto', src: S.url });
  const hot = el('div', { class: 'hot' }), head = el('div', { class: 'head' });
  const a = Math.max(0, it.s - 3), b = Math.min(S.src.duration, it.e + 3);
  hot.style.left = pct((it.s - a) / (b - a)); hot.style.width = pct((it.e - it.s) / (b - a));
  const play = () => { video.currentTime = a; video.play().catch(() => {}); };
  video.addEventListener('loadedmetadata', play, { once: true });
  video.addEventListener('timeupdate', () => {
    head.style.left = pct((video.currentTime - a) / (b - a));
    if (video.currentTime >= b) video.pause();
  });
  player?.pause();
  player = video;
  const pl = el('div', { class: 'player' }, video, el('div', { class: 'win' }, hot, head),
    el('div', { class: 'tc' }, el('span', {}, mmss(a)), el('button', { class: 'btn sm', onclick: play }, '↺ ' + t('replay')), el('span', {}, mmss(b))));
  const counter = el('div', { class: 'k' }, el('span', {}, t('of', { i: S.reviewAt + 1, n: items.length })), el('span', {}, mmss(it.s)));
  const ws = S.words.filter(w => w.s < it.e && w.e > it.s).map(w => w.w).join(' ');
  const q = el('div', { class: 'q' }, counter, el('h3', {}, t('langCard', { lang: t('lang.' + S.keep) })),
    el('div', { class: 'ctx dim' }, ws ? `“${ws}”` : '…'),
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', onclick: () => { S.langDec[it.i] = true; next(); } }, t('keep')),
      el('button', { class: 'btn', onclick: () => { S.langDec[it.i] = false; next(); } }, t('cut'))));
  box.replaceChildren(el('div', { class: `card${S.src.H > S.src.W * 1.1 ? ' tall' : ''}` }, pl, q));
}

// ------------------------------------------------------------------------------- 05 export

function renderSummary() {
  const wait = !ready();
  $('#waitMake').hidden = !wait;
  $('#make').disabled = wait || busy;
  document.querySelectorAll('#res button').forEach(b => b.classList.toggle('on', +b.dataset.res === S.res));
  if (wait) { $('#summary').replaceChildren(); return; }
  const c = cut();
  const f = fmtObj();
  const { W, H } = outputSize(f, S.src.W, S.src.H, S.res);
  $('#summary').replaceChildren(
    el('span', {}, el('b', {}, t('summary', { a: mmss(S.src.duration), b: mmss(c.total) }))),
    el('span', {}, t('lang.' + S.keep)),
    el('span', {}, `${f.id === 'orig' ? 'ORIG' : `${f.w}:${f.h}`} · ${W}×${H}`));
}

let busy = false;
async function make() {
  if (busy) return;
  if (!ready()) { renderSummary(); return; }
  busy = true;
  $('#error').hidden = true;
  $('#make').disabled = true;
  $('#result').hidden = true;
  const bar = $('#pbar'), txt = $('#ptxt');
  $('#progress').hidden = false;
  const show = (f, extra = '') => { bar.style.width = pct(f); txt.textContent = `${t('making')} ${pct(f)} ${extra}`; };
  try {
    const c = cut();
    const f = fmtObj();
    const { W, H } = outputSize(f, S.src.W, S.src.H, S.res);
    if (!(await canEncode(W, H))) throw Object.assign(new Error('encode'), { code: 'encode' });
    show(0);
    const m4a = await masterAudio(S.file, c.segs, { voice: S.voice, onProgress: p => show(p * 0.08) });
    const blob = await render({
      src: S.src, segs: c.segs, W, H, fps: S.fps, frame: frameOpt(), m4a,
      onProgress: p => show(0.08 + p.f * 0.92, '· ' + t('eta', { s: human(p.eta) })),
    });
    show(1);
    if (S.out) URL.revokeObjectURL(S.out);
    S.out = URL.createObjectURL(blob);
    const base = S.file.name.replace(/\.[^.]+$/, '');
    $('#outVideo').src = S.out;
    $('#dl').href = S.out;
    $('#dl').download = `${base}_${S.keep.toUpperCase()}_${f.id}.mp4`;
    $('#result').hidden = false;
    $('#progress').hidden = true;
    // the download is the next thing to press now
    const mk = $('#make');
    mk.classList.remove('primary', 'big');
    mk.dataset.t = 'remake'; mk.textContent = t('remake');
    $('#result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    fail(e, 'render');
    $('#progress').hidden = true;
  } finally {
    busy = false;
    $('#make').disabled = false;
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
  document.querySelectorAll('#quality button').forEach(b => b.addEventListener('click', () => {
    if (S.file) return;
    S.quality = b.dataset.q;
    document.querySelectorAll('#quality button').forEach(x => x.classList.toggle('on', x === b));
    applyTexts();
  }));
  document.querySelectorAll('#fit button').forEach(b => b.addEventListener('click', () => { S.fit = b.dataset.fit; renderFormats(); }));
  $('#pan').addEventListener('input', e => {
    S.pan = +e.target.value;
    const img = S.thumbs[1] || S.thumbs[0];
    const { W, H } = outputSize(fmtObj(), S.src.W, S.src.H, 400);
    if (img) drawStill($('#fmtPreview'), img, W, H);
  });
  $('#pan').addEventListener('change', renderFormats);
  $('#fmtNext').addEventListener('click', () => go(3));
  $('#toExport').addEventListener('click', () => go(4));
  document.querySelectorAll('#res button').forEach(b => b.addEventListener('click', () => { S.res = +b.dataset.res; renderSummary(); }));
  $('#voice').addEventListener('change', e => { S.voice = e.target.checked; });
  $('#make').addEventListener('click', make);
  $('#again').addEventListener('click', () => location.reload());
}

wire();
applyTexts();
go(0);
// the speech model is bigger on WebGPU, which is only used when the GPU has fp16
navigator.gpu?.requestAdapter().then(a => { S.f16 = !!a?.features.has('shader-f16'); applyTexts(); }).catch(() => {});
if (!supported()) fail(Object.assign(new Error('browser'), { code: 'browser' }));
window.__te = S; // for tests
