// Video in and out with the browser's own decoder and encoder (WebCodecs, through mediabunny):
// hardware H.264 where the device has it, so a minute of 1080p renders in about a minute or less.
// Audio comes from ffmpeg.wasm (masterAudio) and is muxed in as already-encoded AAC packets.
import {
  Input, BlobSource, ALL_FORMATS, VideoSampleSink, EncodedPacketSink, Output, Mp4OutputFormat,
  BufferTarget, StreamTarget, CanvasSource, EncodedAudioPacketSource, canEncodeVideo,
} from 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/dist/bundles/mediabunny.min.mjs';
import { Compositor } from './compositor.js';

const canvas = (w, h) => {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
};

/** Opens the user's file. Throws a readable error when the browser can't decode its video. */
export async function openVideo(file) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw Object.assign(new Error('no video track'), { code: 'novideo' });
  const codec = await track.getCodec();
  if (!(await track.canDecode())) throw Object.assign(new Error(`can't decode ${codec}`), { code: 'codec', codec });
  const duration = await input.computeDuration();
  let fps = 30;
  try { fps = (await track.computeFrameRateMetrics()).bestGuessFrameRate || 30; } catch (e) { /* keep 30 */ }
  const audio = await input.getPrimaryAudioTrack();
  return { input, track, codec, W: track.displayWidth, H: track.displayHeight, duration, fps, hasAudio: !!audio };
}

/** Output frame rate: keep 24/25 fps footage as is, everything else becomes 30. */
export const outFps = srcFps => (Math.abs(srcFps - 24) < 0.6 || Math.abs(srcFps - 25) < 0.6 ? Math.round(srcFps) : 30);

/** Upright copies of the frames at `times` (seconds), at most `maxSide` px on the long side. */
export async function grabFrames(src, times, maxSide = 960) {
  const k = Math.min(1, maxSide / Math.max(src.W, src.H));
  const w = Math.round(src.W * k), h = Math.round(src.H * k);
  const sink = new VideoSampleSink(src.track);
  const out = [];
  const sorted = times.map((t, i) => [t, i]).sort((a, b) => a[0] - b[0]);
  const res = new Array(times.length).fill(null);
  let j = 0;
  for await (const s of sink.samplesAtTimestamps(sorted.map(x => x[0]))) {
    if (s) {
      const c = canvas(w, h);
      s.draw(c.getContext('2d'), 0, 0, w, h);
      s.close();
      res[sorted[j][1]] = typeof createImageBitmap === 'function' ? await createImageBitmap(c) : c;
    }
    j++;
  }
  out.push(...res);
  return out;
}

export async function canEncode(W, H) {
  return canEncodeVideo('avc', { width: W, height: H, bitrate: 8e6 });
}

// ------------------------------------------------------------------------------- where the file goes

const OUT = 'media-out-';

/** A new file in the site's private storage to stream the output into, when the browser can
 *  (Safari 26, Chrome, Edge, Firefox): a long video then never has to fit in memory, which on a
 *  phone it wouldn't. Null when it can't (older Safari, private browsing): the file is built in memory. */
async function diskFile() {
  try {
    if (typeof FileSystemFileHandle === 'undefined' || !('createWritable' in FileSystemFileHandle.prototype)) return null;
    const dir = await navigator.storage.getDirectory();
    const name = OUT + Date.now() + '.mp4';
    const handle = await dir.getFileHandle(name, { create: true });
    return { dir, name, handle, writable: await handle.createWritable() };
  } catch (e) {
    return null;
  }
}

/** Deletes the output files this site left in its private storage, except `keep`. */
export async function tidyOutputs(keep) {
  try {
    const dir = await navigator.storage.getDirectory();
    for await (const name of dir.keys()) {
      if (name.startsWith(OUT) && name !== keep) await dir.removeEntry(name).catch(() => {});
    }
  } catch (e) { /* no private storage here */ }
}

/** Deletes one output file from the site's private storage: a video that is no longer the cut. */
export async function dropOutput(name) {
  if (!name) return;
  try { await (await navigator.storage.getDirectory()).removeEntry(name); } catch (e) { /* gone already */ }
}

/**
 * Renders the cut. segs = [{s, e, frames, t0}] (source seconds, frame-aligned at fps);
 * frame = {mode, x, y, zoom}; m4a = mastered audio bytes | null. Returns {blob, name}: the video
 * (a File in the site's private storage when it could be streamed there, `name` its file name).
 */
export async function render({ src, segs, W, H, fps, frame, m4a, onProgress, signal }) {
  const comp = new Compositor(W, H);
  const up = canvas(src.W, src.H);
  const uctx = up.getContext('2d', { alpha: false });
  // a whole number of bits per second: the encoder refuses anything else (720p gave 3555555.6)
  const bitrate = Math.round(Math.max(2.5e6, 8e6 * (W * H) / (1080 * 1920) * (fps / 30)));
  const disk = await diskFile();
  const output = disk
    ? new Output({ format: new Mp4OutputFormat({ fastStart: false }), target: new StreamTarget(disk.writable, { chunked: true, chunkSize: 2 ** 22 }) })
    : new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const vsrc = new CanvasSource(comp.out, { codec: 'avc', bitrate, keyFrameInterval: 2, latencyMode: 'quality' });
  output.addVideoTrack(vsrc, { frameRate: fps });
  let audio = null;
  if (m4a) {
    const ain = new Input({ source: new BlobSource(new Blob([m4a])), formats: ALL_FORMATS });
    const at = await ain.getPrimaryAudioTrack();
    const asrc = new EncodedAudioPacketSource('aac');
    output.addAudioTrack(asrc);
    audio = { at, asrc, config: await at.getDecoderConfig(), first: true };
  }
  await output.start();
  if (audio) {
    audio.it = new EncodedPacketSink(audio.at).packets();
    audio.next = await audio.it.next();
  }
  const pump = async until => {
    if (!audio) return;
    while (!audio.next.done && audio.next.value.timestamp <= until) {
      await audio.asrc.add(audio.next.value, audio.first ? { decoderConfig: audio.config } : undefined);
      audio.first = false;
      audio.next = await audio.it.next();
    }
  };

  const times = [];
  for (const g of segs) for (let n = 0; n < g.frames; n++) times.push(g.s + n / fps);
  const sink = new VideoSampleSink(src.track);
  const t0 = performance.now();
  let i = 0;
  for await (const s of sink.samplesAtTimestamps(times)) {
    if (signal?.aborted) {
      await output.cancel();
      if (disk) await disk.dir.removeEntry(disk.name).catch(() => {});
      throw Object.assign(new Error('canceled'), { code: 'abort' });
    }
    if (s) { s.draw(uctx, 0, 0, src.W, src.H); s.close(); }
    const t = i / fps;
    comp.frame(up, frame, src.W, src.H);
    await vsrc.add(t, 1 / fps);
    await pump(t + 0.5);
    i++;
    if (i % 5 === 0) {
      const el = (performance.now() - t0) / 1000;
      onProgress?.({ f: i / times.length, eta: el / i * (times.length - i), fps: i / el });
    }
  }
  await pump(Infinity);
  await output.finalize();
  if (disk) return { blob: await disk.handle.getFile(), name: disk.name };
  return { blob: new Blob([output.target.buffer], { type: 'video/mp4' }), name: null };
}

/** Draws one framed frame (for the format picker). */
export function still(img, { W, H, frame }) {
  const comp = new Compositor(W, H);
  comp.frame(img, frame, img.width, img.height);
  return comp.out;
}
