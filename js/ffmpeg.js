// ffmpeg.wasm: reads the user's file in place (WORKERFS, no copy), pulls the 16 kHz audio for
// Whisper (and a 24 kHz copy for the preview's sound, with the voice cleaned up as in the final
// file), and masters the cut audio (voice cleanup, -14 LUFS, AAC) for the final file.
import { FFmpeg } from '../vendor/ffmpeg/index.js';

const CORE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm/';
let ff = null, loading = null, mounted = null, logs = [];

async function fetchURL(url, type, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed: ${url}`);
  const total = +res.headers.get('content-length') || 0;
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    onProgress?.(got, total);
  }
  return URL.createObjectURL(new Blob(parts, { type }));
}

export function ffmpegLoad(onProgress) {
  if (loading) return loading;
  loading = (async () => {
    const f = new FFmpeg();
    f.on('log', ({ message }) => { logs.push(message); if (logs.length > 400) logs.splice(0, 200); });
    const [coreURL, wasmURL] = await Promise.all([
      fetchURL(CORE + 'ffmpeg-core.js', 'text/javascript'),
      fetchURL(CORE + 'ffmpeg-core.wasm', 'application/wasm', onProgress),
    ]);
    // its worker from the plain address (this file may be served under v/<release>/, see sw.js)
    const classWorkerURL = new URL('../vendor/ffmpeg/worker.js', import.meta.url).href.replace(/\/v\/[\w.-]+\//, '/');
    await f.load({ coreURL, wasmURL, classWorkerURL });
    ff = f;
    return f;
  })();
  // a failed download (the page starts it early) is tried again on the next call
  loading.catch(() => { loading = null; });
  return loading;
}

/** Closes ffmpeg, freeing all the memory it holds (on phones, between the steps that need it).
 *  The next call loads it again, from the browser's cache. */
export function ffmpegFree() {
  if (!ff) return;
  try { ff.terminate(); } catch (e) { /* already gone */ }
  ff = null; loading = null; mounted = null;
}

async function run(args, onTime) {
  logs = [];
  const h = onTime ? ({ time }) => onTime(time / 1e6) : null;
  if (h) ff.on('progress', h);
  const code = await ff.exec(args);
  if (h) ff.off('progress', h);
  if (code !== 0) throw new Error('ffmpeg: ' + logs.slice(-6).join(' | '));
  return logs.join('\n');
}

/** Makes `file` readable by ffmpeg without copying it into memory. Returns its path. */
export async function mount(file) {
  await ffmpegLoad();
  if (mounted?.file === file) return mounted.path;
  if (mounted) { try { await ff.unmount('/in'); } catch (e) { /* not mounted */ } }
  try { await ff.createDir('/in'); } catch (e) { /* exists */ }
  await ff.mount('WORKERFS', { files: [file] }, '/in');
  mounted = { file, path: '/in/' + file.name };
  return mounted.path;
}

export const VOICE = 'highpass=f=90,equalizer=f=250:t=q:w=1.2:g=-3,equalizer=f=3200:t=q:w=1.0:g=3,'
  + 'highshelf=f=8000:g=1.5,agate=threshold=0.025:ratio=1.8:range=0.5:attack=5:release=220:knee=4';
/** The sound as the final file has it before the cut: 48 kHz stereo (as masterAudio decodes it). */
const AS48 = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';
/** The preview copy is 6 dB down: the voice chain can lift a peak over full scale, and the
 *  preview levels it to -14 LUFS anyway (PREVIEW_SCALE). */
export const PREVIEW_SCALE = 0.5;

let pcm24 = null;
/** Mono 16 kHz float audio of the whole file (what Whisper listens to, and what the voices are told
 *  apart on: raw, as they were tuned). The same run makes a mono 24 kHz 16-bit copy for the
 *  preview's sound (2.9 MB a minute), which previewAudio() hands over: with the voice chain
 *  (`voice`), run at 48 kHz on the same signal as in the final file, so the preview sounds as it
 *  will. (On the two channels' mix: for a phone's recording that is the same, and a stereo gate
 *  costs ffmpeg three times as much.) */
export async function audio16k(file, onTime, { voice = true } = {}) {
  const path = await mount(file);
  pcm24 = null;
  const pre = `${AS48},pan=mono|c0=0.5*c0+0.5*c1,${voice ? VOICE + ',' : ''}volume=${PREVIEW_SCALE},aresample=24000`;
  await run(['-hide_banner', '-i', path, '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 'f32le', '/a16.raw',
    '-vn', '-map', '0:a:0', '-af', pre, '-f', 's16le', '/a24.raw'], onTime);
  const p = await ff.readFile('/a24.raw');
  await ff.deleteFile('/a24.raw');
  pcm24 = { rate: 24000, data: p.byteOffset % 2 ? new Int16Array(p.slice().buffer) : new Int16Array(p.buffer, p.byteOffset, p.byteLength >> 1) };
  const data = await ff.readFile('/a16.raw');
  await ff.deleteFile('/a16.raw');
  return new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4);
}

/** The preview's copy of the audio from the last audio16k(), {rate, data: Int16Array}, once. */
export function previewAudio() {
  const p = pcm24;
  pcm24 = null;
  return p;
}

/**
 * The output soundtrack: the voice chain over the source (so a stretch sounds as it did around it),
 * every kept segment cut sample-exact (to match the frame-aligned video), 12 ms fades at each join
 * so cuts don't click, then two-pass loudnorm to -14 LUFS and AAC 192k. The preview (editor.js)
 * does the same, in the same order: cleaned, cut and faded, levelled. `segs` = [{s, e, qa?, qb?}] in source seconds; a segment's sound starts at qa and
 * ends at qb when those are set (the other voice's short sound at an edge, quietEdges). Returns the
 * .m4a bytes.
 * The cut parts are 16-bit WAV, read in place through the concat demuxer: an hour of kept speech
 * takes about 0.7 GB of ffmpeg's memory that way, against 2.8 GB as float WAV joined into one file.
 */
export async function masterAudio(file, segs, { voice = true, lufs = -14, onProgress } = {}) {
  const path = await mount(file);
  const total = segs.reduce((a, g) => a + (g.e - g.s), 0);
  const parts = [];
  const B = 48;
  let doneT = 0;
  // batches keep the filter graph small; each batch decodes only its own stretch of the source
  for (let i = 0, k = 0; i < segs.length; i += B, k++) {
    const batch = segs.slice(i, i + B);
    const t0 = Math.max(0, batch[0].s - 1);
    const t1 = batch.at(-1).e + 1;
    // (the second before the first stretch warms the voice chain up)
    // (6 dB of room after the chain, whose EQ lifts the peaks: the parts are 16-bit, and the
    // level is set again by loudnorm)
    const g = [`[0:a]${AS48},${voice ? VOICE + ',volume=0.5,' : ''}asplit=${batch.length}${batch.map((_, j) => `[i${j}]`).join('')}`];
    batch.forEach((sg, j) => {
      const a = sg.s - t0, d = sg.e - sg.s;
      const f = Math.min(0.012, d / 4);
      // the sound starts at qa and ends at qb when those are set (quietEdges): silent outside them
      const qa = sg.qa != null ? Math.min(d / 2, Math.max(0, sg.qa - sg.s)) : 0;
      const qb = sg.qb != null ? Math.max(qa + 2 * f, Math.min(d, sg.qb - sg.s)) : d;
      g.push(`[i${j}]atrim=start_sample=${Math.round(a * 48000)}:end_sample=${Math.round((a + d) * 48000)},asetpts=PTS-STARTPTS,`
        + `afade=t=in:st=${qa.toFixed(4)}:d=${f.toFixed(4)},afade=t=out:st=${(qb - f).toFixed(4)}:d=${f.toFixed(4)}[o${j}]`);
    });
    g.push(`${batch.map((_, j) => `[o${j}]`).join('')}concat=n=${batch.length}:v=0:a=1[out]`);
    const name = `/part${k}.wav`;
    await run(['-hide_banner', '-ss', t0.toFixed(3), '-t', (t1 - t0).toFixed(3), '-i', path, '-filter_complex', g.join(';'),
      '-map', '[out]', '-c:a', 'pcm_s16le', name], t => onProgress?.(0.5 * Math.min(1, (doneT + t) / total)));
    doneT += batch.reduce((a, sg) => a + sg.e - sg.s, 0);
    parts.push(name);
  }
  let input = ['-i', parts[0]];
  if (parts.length > 1) {
    await ff.writeFile('/parts.txt', parts.map(p => `file '${p}'`).join('\n'));
    input = ['-f', 'concat', '-safe', '0', '-i', '/parts.txt'];
  }
  const base = `loudnorm=I=${lufs}:TP=-2:LRA=11`;
  const log = await run(['-hide_banner', '-nostats', ...input, '-af', `${base}:print_format=json`, '-f', 'null', '-'],
    t => onProgress?.(0.5 + 0.25 * Math.min(1, t / total)));
  let ln = base;
  try {
    const j = JSON.parse(log.slice(log.lastIndexOf('{'), log.lastIndexOf('}') + 1));
    ln = `${base}:measured_I=${j.input_i}:measured_TP=${j.input_tp}:measured_LRA=${j.input_lra}:measured_thresh=${j.input_thresh}:offset=${j.target_offset}:linear=true`;
  } catch (e) { /* fall back to one-pass loudnorm */ }
  // the WAV parts read back as two channels with no layout: ffmpeg.wasm then can't settle a layout
  // with the AAC encoder (the export failed without the voice chain here): aformat says it
  await run(['-hide_banner', ...input, '-af', `${ln},aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo`,
    '-c:a', 'aac', '-b:a', '192k', '/master.m4a'],
    t => onProgress?.(0.75 + 0.25 * Math.min(1, t / total)));
  const out = await ff.readFile('/master.m4a');
  await ff.deleteFile('/master.m4a');
  for (const p of parts) await ff.deleteFile(p);
  if (parts.length > 1) await ff.deleteFile('/parts.txt');
  return out;
}

/** True when the file has an audio stream ffmpeg can read. */
export async function hasAudio(file) {
  const path = await mount(file);
  logs = [];
  await ff.exec(['-hide_banner', '-i', path]);
  return /Stream #\d+:\d+.*Audio:/.test(logs.join('\n'));
}
