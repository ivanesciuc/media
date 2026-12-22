# Media

**Hey Media Team, qual language quieres?** Media is a tool for the church's media
team: a free web page that takes an interpreted sermon (speaker and interpreter taking turns
in Portuguese, English or Spanish), keeps only the language you choose, reframes it, captions it
in one of the Dunamis styles and hands back an MP4 ready to post.

Live: https://ivanesciuc.github.io/media/ (GitHub Pages serves this repo's `main` branch as it
is, so a push to `main` is a release).

Everything runs in the visitor's browser. The video is never uploaded anywhere: there is no
server, no account and no cost to the person using it or to whoever hosts the page.

## The flow

1. **Video**: pick or drop a file. Analysis starts right away in the background.
2. **Language**: which language stays (PT, EN or ES), with how much of the audio each one has.
3. **Format**: 9:16, 4:5, 1:1, 3:4, 2:3, 4:3, 16:9, 21:9 or the original shape; fill (crop, with a
   framing slider) or the whole picture over a blurred background.
4. **Style**: a real frame of the video in each style (Clip, Stage, Convocação, Altar, Hangout, or
   just the cut), with the captions and the grade.
5. **Review**: only what the machine was unsure about. Each question plays the moment itself, from
   3 s before to 3 s after, with the words in context and suggested spellings. Pieces whose language
   was unclear get a keep / cut question. The whole transcript can be edited, and any word can be
   made the keyword.
6. **Done**: the MP4 (H.264 + AAC, 1080p or 720p, loudness at -14 LUFS) and the captions as `.srt`.

## How it works

| part | does | runs on |
|---|---|---|
| `js/segment.js` | speech regions and short pieces from the audio energy | worker |
| `js/asr-core.js` | Whisper (transformers.js): language of each piece, then word timings and confidence | worker (WebGPU when it has fp16, else wasm) |
| `js/analyze.js` | calibrates the language scores on the video itself, builds the cut, finds the quiet point at each edge, picks what to review | page |
| `js/ffmpeg.js` | ffmpeg.wasm: 16 kHz audio for Whisper; the final audio (cut with short fades, voice clean-up, two-pass loudnorm, AAC) | worker |
| `js/compositor.js` | framing, the style's 3D LUT and vignette in WebGL2, the film gate | page |
| `js/captions.js` | the five caption engines (phrase, stack, spread, build) and their animations, drawn on canvas | page |
| `js/render.js` | mediabunny: WebCodecs decode, H.264 encode and MP4 mux | page |
| `js/app.js`, `js/i18n.js`, `css/app.css` | the page, in PT, EN and ES | page |

`coi.js` and `sw.js` add the cross-origin isolation headers GitHub Pages cannot send, so the
speech model can use several threads (about twice as fast).

The first visit downloads the speech model (about 250 MB for "high", 80 MB for "fast"; a bit more
on WebGPU) and ffmpeg (about 32 MB). The browser keeps them, so later visits start at once.

**Browsers:** built and tested in Chrome on a computer (Edge and Brave use the same engine). Safari
16.4+ and Firefox 130+ have the features it needs (WebCodecs, WebGL2, module workers) but have not
been tested yet. On a phone, keep clips short: the speech model needs a lot of memory. A browser
without WebCodecs gets a message on the first screen instead of a broken page.

## Working on it

No build step. Serve the folder and open it:

```bash
python3 -m http.server 8000   # then http://localhost:8000/
```

The fonts (WOFF2), the grades (33³ LUTs in `assets/luts/`), the colours and caption styles in
`js/brand-data.js` and the link preview `assets/og.png` are generated from the Dunamis brand kit
by the scripts in `tools/`. They read the brand kit from the studio repo (the one with `brand/`
and the video-editor skill), so run them with its path after changing the brand:

```bash
STUDIO=/path/to/studio python3 tools/build_assets.py   # fonts, LUTs, brand-data.js, tokens.css
STUDIO=/path/to/studio python3 tools/build_og.py       # assets/og.png
```

The page itself is drawn in the kit's `sage_forest` palette
(`css/tokens.css`), with Inter Tight for headings and controls and Literata for reading text.

## Credits and licences

- Speech: [Whisper](https://github.com/openai/whisper) (MIT) through
  [transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0), ONNX models by
  `onnx-community` on Hugging Face.
- Audio: [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) (MIT wrapper, vendored in
  `vendor/ffmpeg/`; the core bundles FFmpeg, LGPL/GPL).
- Video: [mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0).
- Fonts: Inter Tight and Literata (page), Anton, Archivo, DM Serif Display, Playfair Display and
  Poppins (captions), all under the SIL Open Font License, texts in `assets/fonts/LICENSES/`.
- Made by [@thedunamismovement](https://instagram.com/thedunamismovement).
