# Media

**Hey Media Team, qual language quieres?** Media is a tool for the church's media
team: a free web page that takes an interpreted sermon (speaker and interpreter taking turns
in Portuguese, English or Spanish), keeps only the language you choose, cleans up the voice and
hands back the MP4. It only cuts: no captions, no colour grade.

Live: https://ivanesciuc.github.io/media/ (GitHub Pages serves this repo's `main` branch as it
is, so a push to `main` is a release).

Everything runs in the visitor's browser. The video is never uploaded anywhere: there is no
server, no account and no cost to the person using it or to whoever hosts the page.

## The flow

1. **Video**: pick or drop a file. The speech model and ffmpeg start downloading as soon as the
   page opens, and the audio is read as soon as the file is in.
2. **Languages**: two questions. *Which languages are spoken in this video?* (any of PT, EN, ES:
   the language of each piece is only looked for among these), then *Qual language te gustarías
   to keep?*, with how much of the audio each one has. With one language there is nothing to cut.
3. **Text**: the kept language's words appear while Whisper is still listening, one window
   (about 28 s) at a time. They only have to be roughly right: what matters is where each language
   starts and ends. So red marks only what can change the cut, and a tap opens a pop-up right above
   it that plays the moment and asks keep or cut:
   - a phrase whose language is in doubt. Pieces Whisper can settle itself are not asked: if the
     kept language's words came out sure (two or more, geometric mean ≥ 0.85) the piece stays, and
     if none were heard it goes;
   - a word Whisper was unsure of, but only at a hand-off: when the speech just before it and just
     after it are in different languages, so it could belong to either voice. Between two words of
     the same language it is let go. A "cut" answer drops the word, and anything between it and
     the other language, at the quietest moment next to it.

   Whisper does not wait for the answers. The full word review that came before (every doubtful
   word, with Whisper's other reading and a field to type the right one) is kept for when the words
   matter again: add `?review=words` to the address, and see [docs/word-review.md](docs/word-review.md).
4. **Format**: 9:16, 4:5, 1:1, 3:4, 2:3, 4:3, 16:9, 21:9 or the original shape; fill (crop, with a
   framing slider) or the whole picture over a blurred background.
5. **Done**: the MP4 (H.264 + AAC, 1080p or 720p). The audio is cut with short fades so the joins
   don't click, lightly cleaned up (rumble filter, a gentle EQ and noise gate; can be turned off)
   and brought to -14 LUFS. Unanswered doubts go by the detected language.

## How it works

| part | does | runs on |
|---|---|---|
| `js/segment.js` | speech regions and short pieces from the audio energy | worker |
| `js/asr-core.js` | Whisper (transformers.js; small on computers, base on phones): language of each piece, the kept language's words with timings, how sure it was of each word (and, for the word review, its best other reading) | worker (WebGPU when it has fp16, else wasm; always wasm on phones) |
| `js/analyze.js` | calibrates the language scores on the video itself, finds the doubtful words that sit at a hand-off, builds the cut, finds the quiet point at each hand-off | page |
| `js/ffmpeg.js` | ffmpeg.wasm: 16 kHz audio for Whisper; the final audio (cut with short fades, voice clean-up, two-pass loudnorm, AAC) | worker |
| `js/formats.js`, `js/compositor.js` | the output formats; framing (crop to fill, or the whole picture over a blurred copy) | page |
| `js/render.js` | mediabunny: WebCodecs decode, H.264 encode and MP4 mux, streamed into a file in the site's private storage where the browser allows it (else built in memory) | page |
| `js/app.js`, `js/i18n.js`, `css/app.css` | the page, in PT, EN and ES | page |

`coi.js` and `sw.js` add the cross-origin isolation headers GitHub Pages cannot send, so the
speech model can use several threads (about twice as fast). Safari refuses a module script from a
CDN inside an isolated worker, which stopped the speech worker on iPhones and Macs: so the worker
downloads Transformers.js and imports it from a blob of its own, and ONNX Runtime's engine is
served from this repo (`vendor/ort/`).

The first visit downloads the speech model and ffmpeg (about 7 MB compressed); the browser keeps
them, so later visits start at once. On computers the model is Whisper small (about 250 MB; 320 MB
on WebGPU). Phones get Whisper base (about 80 MB): it puts about twice as many pieces in the wrong
language and marks more words red, but small does not fit in a phone's memory.

**Phones.** A browser tab on an iPhone gets about 2 GB before iOS closes it, so on phones and
tablets the page:

- restarts the speech worker every 120 pieces of the language step and after every transcript
  window (ONNX Runtime's memory only grows while a worker lives; a restart costs a few seconds);
- closes ffmpeg once the audio is read, and both ffmpeg and the speech worker before the video is
  encoded;
- streams the output into a file instead of memory (Safari 26 and later);
- keeps the screen on while it works (the page must stay open and in front).

Tested in Playwright's WebKit with an iPhone profile and its memory capped at 2 GB: a 55-second
video and a 15-minute video went through to the finished MP4 under the cap.

**Browsers:** tested in Chrome on a computer (Edge and Brave use the same engine) and in WebKit,
the engine of Safari, on an iPhone profile. Firefox 130+ has the features it needs (WebCodecs,
module workers) but has not been tested. A browser without WebCodecs gets a message on the first
screen instead of a broken page.

## Working on it

No build step. Serve the folder and open it:

```bash
python3 -m http.server 8000   # then http://localhost:8000/
```

The fonts (WOFF2), the colours in `css/tokens.css` and the link preview `assets/og.png` are
generated from the Dunamis brand kit by the scripts in `tools/`. They read the brand kit from the
studio repo (the one with `brand/`), so run them with its path after changing the brand:

```bash
STUDIO=/path/to/studio python3 tools/build_assets.py   # fonts, tokens.css
STUDIO=/path/to/studio python3 tools/build_og.py       # assets/og.png
```

The page itself is drawn in the kit's `sage_forest` palette
(`css/tokens.css`), with Inter Tight for headings and controls and Literata for reading text.

## Credits and licences

- Speech: [Whisper](https://github.com/openai/whisper) (MIT) through
  [transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0) and
  [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (MIT, its wasm vendored in
  `vendor/ort/`), ONNX models by `onnx-community` on Hugging Face.
- Audio: [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) (MIT wrapper, vendored in
  `vendor/ffmpeg/`; the core bundles FFmpeg, LGPL/GPL).
- Video: [mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0).
- Fonts: Inter Tight and Literata, under the SIL Open Font License, texts in
  `assets/fonts/LICENSES/`.
- Made by Matheus Ivanesciuc.
