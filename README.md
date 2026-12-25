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
   timeline. Anything can be kept or cut, not only what Whisper asks about:
   - tap a piece's language (the label under the waveform) and that piece switches between kept
     and cut;
   - the part under the playhead is outlined, from the nearest edge on each side; *Manter esta
     parte* / *Cortar esta parte* keeps or cuts all of it, and ✂ *Dividir* splits it at the
     playhead first, so that only one side changes (split twice to pick out a stretch);
   - ⏮ ⏭ jump to the previous and next cut and play it; *Desfazer* takes back the last change,
     answers to the questions included.

   Below, the **preview of the final video** plays only the stretches that stay, one after the
   other, so you can scroll down, watch, go back up and adjust until it is right. The MP4 is
   made from the same cut. The preview only joins the stretches, as the MP4 does, with nothing
   added: its sound comes from a 24 kHz copy of the audio (made with Whisper's, 2.9 MB a minute)
   played through Web Audio, each stretch scheduled to start on the sample where the one before
   ends, with 5 ms fades so the joins don't click. So nothing is heard twice, stretched or late,
   however slowly the phone seeks (the earlier preview, which played the video's own sound, did
   all three on an iPhone). The picture follows the sound: two muted videos take turns, the one off
   screen waiting at the next stretch, so a join is a switch rather than a seek; a picture that
   drifts is nudged back by its speed, and it never runs on into a part that is cut. Recorded, the
   preview's sound is the kept stretches sample for sample, with no gap at the joins. On an iPhone
   older than iOS 16.4 (Web Audio there is silent with the ringer off) one video plays with its own
   sound and seeks at each join: it can pause for a moment there, but repeats nothing. The volume
   levelling and the voice cleanup are left for the MP4.

   Both players read where the video is from the frames it shows (`requestVideoFrameCallback`)
   and only seek once a video has a frame. Safari on iPhone, asked to seek before that, can leave
   the seek hanging while the video plays: the timeline then stood still, and the preview never
   jumped over the cut parts, so it looked unedited. A `#t=0.001` on the video's address makes
   Safari show the first frame before anything plays.

   The cut fills in while Whisper is still listening (one window of about 28 s at a time), and
   the edits sit on top of it. Whisper's own questions are red on the timeline (and counted in the
   bar above it, a tap goes to the next one); at the playhead a card asks *este trecho é em
   Português?*, with the time and the words of that part, and keep or cut. An answer also
   settles any other open question on the same moment. The questions are:
   - a phrase whose language is in doubt. Pieces Whisper can settle itself are not asked: if the
     kept language's words came out sure (two or more, geometric mean ≥ 0.85) the piece stays, and
     if none were heard it goes. Nor are pieces the voices settled (see below);
   - a word Whisper was unsure of, but only at a hand-off: when the speech just before it and just
     after it are in different languages, so it could belong to either voice (a word long enough
     for its voice to be clear is settled by it, see below). Between two words of the same
     language it is let go. A "cut" answer drops the word, and anything between it and the other
     language, at the quietest moment next to it.

   **Voices.** Before the languages are looked for, Media finds who speaks when (WeSpeaker, a
   6.7 MB voice model; 3–8 s for a minute of video). The speech is cut into stretches of about
   0.8 s, each gets a voice print, and the prints are grouped into voices with no help from
   Whisper. Where a piece holds two voices with no pause between them (the interpreter starts as
   the preacher ends) it is split where the voice changes: each point is heard with a window
   before it and one after it (0.1 s apart, then 0.05 s), and the split stays only when the two
   windows clearly differ and each part, heard whole, is clearly one of the voices (parts of 0.6 s
   or more). At such a split the cut leans 0.2 s into the other voice, so that where one speaks
   over the other the kept language isn't cut short. Then Whisper names the voices: a voice whose
   sure pieces are 80% or more in one language speaks that language, and a voice heard in both
   (one person speaking both languages) is left out. The voices are used only when they are real:
   each stretch nearer its own voice (made without it) than any other in 80% or more of cases,
   the voices well apart, and a clear voice on 70% or more of the speech. A clear voice then
   decides its pieces' language and settles their questions, and a weak one against Whisper's
   answer makes the piece a question. The bar above the timeline says *2 voices, one per
   language*. When the transcript is done, a doubtful word at a hand-off that lasts 0.45 s or
   more is heard by its voice too: if it is clearly the kept language's voice, its question goes.
   At that length a word of the other voice passed for this one 2% of the time; shorter words
   stay questions (at 0.3 s, 20%). Two voices at once can't be told apart by the print, which
   takes after one of them, so overlaps are left to the lean at the cut.

   Tested on the two videos with a preacher and an interpreter, phone settings: 15 questions
   became 9 (computer: 7 became 3), and no piece went the wrong way without a question. On harder
   cases made from the same two videos (hand-offs with no pause, half a second of overlap at the
   same level and with Portuguese 4 dB louder, a second of Portuguese over the English; 12 cases),
   compared with the earlier voice check: the Portuguese cut away went from 6.4 s to 2.8 s and the
   questions from 10 to 3, with about as much English left in (7.7 s against 7.2 s). With voice
   prints made at random, 500 times, the voices switched themselves off every time.

   The full word review that came before (every doubtful word, with Whisper's other reading and a
   field to type the right one) is kept for when the words matter again: add `?review=words` to
   the address, and see [docs/word-review.md](docs/word-review.md).
4. **Format**: 9:16, 4:5, 1:1, 3:4, 2:3, 4:3, 16:9, 21:9 or the original shape; fill (crop, with a
   framing slider) or the whole picture over a blurred background.
5. **Done**: the MP4 (H.264 + AAC, 1080p or 720p). The audio is cut with short fades so the joins
   don't click, lightly cleaned up (rumble filter, a gentle EQ and noise gate; can be turned off)
   and brought to -14 LUFS. Unanswered questions go by the detected language.

## How it works

| part | does | runs on |
|---|---|---|
| `js/segment.js` | speech regions and short pieces from the audio energy | worker |
| `js/asr-core.js` | Whisper (transformers.js; small on computers, base on phones): language of each piece, the kept language's words with timings, how sure it was of each word (and, for the word review, its best other reading) | worker (WebGPU when it has fp16, else wasm; always wasm on phones) |
| `js/asr-core.js` (voices) | a WeSpeaker voice print of a stretch of audio (256 numbers), with a model of its own that is let go of once the prints are made | worker (wasm) |
| `js/voices.js` | who speaks when: groups the prints into voices, splits a piece where the voice changes with no pause, checks that the voices are real (`findVoices`, worker); names each voice's language and lets a clear voice decide (`voiceLangs`) or settle a doubtful word (`wordVoice`, page) | worker, page |
| `js/analyze.js` | calibrates the language scores on the video itself, finds the doubtful words that sit at a hand-off, builds the cut (leaning into the other voice at a voice split), finds the quiet point at each hand-off | page |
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
  memory), before the error is shown. A transcript window whose words had already shown is run
  again for its scores only (they decide the questions), so the result is the same as without the
  crash. The worker also tries the download of Transformers.js three times;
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
