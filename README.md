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
3. **Review**: the cut on a timeline of the whole video, like an editing app's. Above it the
   original plays, and it darkens wherever the cut leaves the picture out, so an edge that cuts
   into a word, or a stretch of the other language left in, shows up while you listen. The
   timeline has a fixed playhead in the middle; swipe it (or drag with a mouse) to scrub, tap to
   jump, pinch or use − and + to zoom. Each stretch that stays is green with a grip at each end:
   drag a grip to make the stretch longer or shorter, and it plays the moment around the new
   edge. The waveform, the language of each piece and the words Whisper heard are drawn on the
   timeline. Anything can be kept or cut:
   - tap a piece's language (the label under the waveform) and that piece switches between kept
     and cut;
   - the part under the playhead is outlined, from the nearest edge on each side; *Manter esta
     parte* / *Cortar esta parte* keeps or cuts all of it, and ✂ *Dividir* splits it at the
     playhead first, so that only one side changes (split twice to pick out a stretch);
   - ⏮ ⏭ jump to the previous and next cut and play it; *Desfazer* takes back the last change.

   Below, the **preview of the final video** plays only the stretches that stay, one after the
   other, so you can scroll down, watch, go back up and adjust until it is right. The MP4 is
   made from the same cut. The preview joins the stretches the way the MP4 does: two videos take
   turns, the one off screen waiting at the next stretch, so a join is a switch rather than a seek
   (a seek decodes from the key frame before, and stood the picture and the sound still for half
   a second at every join). Where Web Audio can be used (computers, and iPhones with iOS 16.4 or
   later), the sound gets the same 12 ms fades at each join and the same voice equaliser; only the
   volume levelling is left for the MP4. Recorded, the preview's sound follows the MP4's within
   10 ms over a dozen joins.

   Both players read where the video is from the frames it shows (`requestVideoFrameCallback`)
   and only seek once a video has a frame. Safari on iPhone, asked to seek before that, can leave
   the seek hanging while the video plays: the timeline then stood still, and the preview never
   jumped over the cut parts, so it looked unedited. A `#t=0.001` on the video's address makes
   Safari show the first frame before anything plays.

   **Nothing is asked.** The cut is placed as soon as the languages are known, and the review
   opens on it: Media decides every piece itself and leans towards keeping. A piece whose
   language stays unclear is kept, and so is a piece where both voices are heard at once (one
   speaking over the other), since better a few words of the other language than a word of the
   kept one lost. Then the kept language is transcribed, window by window, only to write its
   words on the timeline: the transcript never moves the cut, and it waits while the MP4 is made.

   **Edges.** An edge only ever moves outwards from the pieces that stay, so no word of the kept
   language is cut short:
   - at a hand-off (the other voice starting with less than 0.1 s between them, where one can
     start before the other ends), as far as the kept voice is still heard. The voice's reach across each hand-off is traced with prints of
     0.4 s every 0.1 s, from the hand-off outwards, while that voice beats the other; it reaches
     on under the other voice where they overlap, and covers a change of voice placed a little
     late. A hand-off into the kept language starts 0.05 s earlier still (a soft first consonant);
   - after the last word of a stretch, past its tail (the sound falling into the quiet) up to just
     before the next voice starts, when that is within 0.4 s (a rise of 6 dB out of the quiet).
   - a short stretch of the other voice (1.5 s or less) in the middle of one piece of the kept
     voice, with no pause either side, stays: the kept voice most likely went on under it.

   Measured against a cut the user made by hand of the 55 s test sermon (keeping Portuguese; on
   audible time, silence left out), the Portuguese cut away went from 3.2 s to 1.1 s (half of what
   is left is English the user kept too), for 0.5 s more of English, mostly the fading end of an
   interpreter's word. The three words that were cut short (*Espírito Sant-*, *Sagradas let-*,
   *-que essa era*) are now whole. On harder cases made from the two test videos (12 cases:
   hand-offs with no pause, half a second of overlap, Portuguese 4 dB louder, a second of
   Portuguese over the English), against the same cut with the pieces' own edges, the kept
   language cut away went from 4.1 s to 3.3 s keeping Portuguese and from 9.3 s to 3.0 s keeping
   English, with about 0.8 s more of the other language left in per minute.

   **Voices.** Before the languages are looked for, Media finds who speaks when (WeSpeaker, a
   6.7 MB voice model; 5–15 s for a minute of video on a phone). The speech is cut into stretches
   of about 0.8 s, each gets a voice print, and the prints are grouped into voices with no help
   from Whisper. Where a piece holds two voices with no pause between them (the interpreter starts
   as the preacher ends) it is split where the voice changes: each point is heard with a window
   before it and one after it (0.1 s apart, then 0.05 s), and the split stays only when the two
   windows clearly differ and each part, heard whole, is clearly one of the voices (parts of 0.6 s
   or more). Then Whisper names the voices: a voice whose sure pieces are 80% or more in one
   language speaks that language, and a voice heard in both (one person speaking both languages)
   is left out. The voices are used only when they are real: each stretch nearer its own voice
   (made without it) than any other in 80% or more of cases, the voices well apart, and a clear
   voice on 70% or more of the speech. A clear voice then decides its pieces' language. The bar
   above the timeline says *2 voices, one per language*. With voice prints made at random, 500
   times, the voices switched themselves off every time; without them, the hand-offs get a lean
   of 0.2 s into the other voice where the voice changes with no pause, and the rest is the same.

   The full word review that came before (every doubtful word, with Whisper's other reading and a
   field to type the right one) is kept for when the words matter again: add `?review=words` to
   the address, and see [docs/word-review.md](docs/word-review.md).
4. **Format**: 9:16, 4:5, 1:1, 3:4, 2:3, 4:3, 16:9, 21:9 or the original shape; fill (crop, with a
   framing slider) or the whole picture over a blurred background.
5. **Done**: the MP4 (H.264 + AAC, 1080p or 720p). The audio is cut with short fades so the joins
   don't click, lightly cleaned up (rumble filter, a gentle EQ and noise gate; can be turned off)
   and brought to -14 LUFS.

## How it works

| part | does | runs on |
|---|---|---|
| `js/segment.js` | speech regions and short pieces from the audio energy | worker |
| `js/asr-core.js` | Whisper (transformers.js; small on computers, base on phones): language of each piece, the kept language's words with timings, how sure it was of each word (and, for the word review, its best other reading) | worker (WebGPU when it has fp16, else wasm; always wasm on phones) |
| `js/asr-core.js` (voices) | a WeSpeaker voice print of a stretch of audio (256 numbers), with a model of its own that is let go of once the prints are made | worker (wasm) |
| `js/voices.js` | who speaks when: groups the prints into voices, splits a piece where the voice changes with no pause, traces each voice's reach across the hand-offs, checks that the voices are real (`findVoices`, `edgeReach`, worker); names each voice's language and lets a clear voice decide, or marks two voices at once (`voiceLangs`, page) | worker, page |
| `js/analyze.js` | calibrates the language scores on the video itself, builds the cut and places its edges outwards so the kept language's words stay whole (`buildBlocks`, `bridge`, `placeEdges`) | page |
| `js/editor.js` | the review step: the timeline (canvas), the grips, the darkened original and the preview of the result; the edits are kept as a list on top of the automatic cut (`applyEdits` in `js/analyze.js`) | page |
| `js/ffmpeg.js` | ffmpeg.wasm: 16 kHz audio for Whisper; the final audio (cut with short fades, voice clean-up, two-pass loudnorm, AAC) | worker |
| `js/formats.js`, `js/compositor.js` | the output formats; framing (crop to fill, or the whole picture over a blurred copy) | page |
| `js/render.js` | mediabunny: WebCodecs decode, H.264 encode and MP4 mux, streamed into a file in the site's private storage where the browser allows it (else built in memory) | page |
| `js/app.js`, `js/i18n.js`, `css/app.css` | the page, in PT, EN and ES | page |

`coi.js` and `sw.js` add the cross-origin isolation headers GitHub Pages cannot send, so the
speech model can use several threads (about twice as fast). Safari refuses a module script from a
CDN inside an isolated worker, which stopped the speech worker on iPhones and Macs: so the worker
downloads Transformers.js and imports it from a blob of its own, and ONNX Runtime's engine is
served from this repo (`vendor/ort/`).

**Releases.** Browsers keep scripts in memory, and GitHub Pages lets them (and its own servers)
keep each file for 10 minutes, so right after a release a page could run the new `index.html` with
an old `app.js` (this happened on an iPhone, twice). So each release loads its own files: a small
script in `index.html` loads every script and style as `file?v=<release>`, an address no earlier
release had, where the release is the page's Last-Modified date (GitHub Pages sets every file's to
the time of the deploy). An import map gives the modules' imports the same addresses (a new module
goes in its list), and `js/app.js` starts the speech worker with the release too, whose own imports
follow it. This works with or without the service worker, which also checks every file with the
server before it is used (a 304 when it hasn't changed). Pages of an earlier release asked for
their files under `v/<release>/`; the service worker still maps those to the real files.

The first visit downloads the speech model and ffmpeg (about 7 MB compressed); the browser keeps
them, so later visits start at once. On computers the model is Whisper small (about 250 MB; 320 MB
on WebGPU). Phones get Whisper base (about 80 MB): it puts about twice as many pieces in the wrong
language and marks more words red, but small does not fit in a phone's memory.

**Phones.** A browser tab on an iPhone gets about 2 GB before iOS closes it, so on phones and
tablets the page:

- restarts the speech worker every 120 pieces of the language step and after every transcript
  window (ONNX Runtime's memory only grows while a worker lives; a restart costs a few seconds);
- keeps a copy of the 16 kHz audio on disk (Cache Storage) while it works, so that a new speech
  worker can take over from one that stops;
- tries a job again (the audio's pieces, a batch of the language step, a transcript window) when
  its worker crashed, couldn't get its memory ("RangeError: Out of memory": iOS can take a moment
  to take back the memory of the worker before) or lost a download: after a pause (1.5, 3, then
  4.5 s) a new worker tries, up to four times in all, the last two on one thread (slower, much less
  memory), before the error is shown (a transcript that fails is left out quietly: it only writes
  the words on the timeline). A transcript window whose words had already come is not run again.
  The worker also tries the download of Transformers.js three times;
- closes ffmpeg once the audio is read, and both ffmpeg and the speech worker before the video is
  encoded;
- streams the output into a file instead of memory (Safari 26 and later);
- keeps the screen on while it works (the page must stay open and in front).

Tested in Playwright's WebKit with an iPhone profile and its memory capped at 2 GB: a 55-second
video and a 15-minute video went through to the finished MP4 under the cap. With the speech worker
made to crash at each stage (five crashes in one run) the 55-second video gave the same questions
and the same MP4, byte for byte, as without them. The review step's tools (split, keep / cut a
part, a tap on a language, answers and their undo) are tested in Chromium and WebKit, and a video
made after editing is as long as the edited cut. Playback is tested in Chromium with Safari's
hanging seek imitated (WebKit on Linux cannot play these videos).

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
- Voices: [WeSpeaker](https://github.com/wenet-e2e/wespeaker) ResNet34 trained on VoxCeleb
  (`wespeaker-voxceleb-resnet34-LM`, licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)),
  converted to ONNX by `onnx-community`.
- Audio: [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) (MIT wrapper, vendored in
  `vendor/ffmpeg/`; the core bundles FFmpeg, LGPL/GPL).
- Video: [mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0).
- Fonts: Inter Tight and Literata, under the SIL Open Font License, texts in
  `assets/fonts/LICENSES/`.
- Made by Matheus Ivanesciuc.
