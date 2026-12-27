# Media

**Hey Media Team, who se queda no vídeo?** Media is a tool for the church's media team: a free
web page that takes a sermon with an interpreter (the preacher and the interpreter taking turns,
in Portuguese, English or Spanish), takes the interpreter's voice out, keeps everything the
preacher says (in any language, even when they switch languages in the middle), cleans up the
voice and hands back the MP4. It cuts by person, not by language: when the voices can't be told
apart, it falls back to keeping one language. It only cuts: no captions, no colour grade.

Live: https://ivanesciuc.github.io/media/ (GitHub Pages serves this repo's `main` branch as it
is, so a push to `main` is a release).

Everything runs in the visitor's browser. The video is never uploaded anywhere: there is no
server, no account and no cost to the person using it or to whoever hosts the page.

## The flow

Four steps. A bar at the bottom of the screen has *Back*, the step you are on and *Continue* (on
the last step, *Download MP4*); the rail at the top takes you to any step you have been to; and
the browser's own back and forward buttons move between the steps (and, on the language fallback,
between its two questions) instead of leaving the page. Going back changes nothing: the cut, the
edits and the video made are all still there (only swapping the two voices on *Who's who* starts
the edits over, since they were made on the other cut). With a video loaded, a computer's browser asks before the page is
closed or reloaded.

1. **Video**: pick or drop a file. ffmpeg starts downloading as soon as the page opens, and the
   analysis starts as soon as the file is in: nothing is asked before it.
2. **Who's who** (*Quem é quem*): while Media reads the audio, finds where there is speech and
   tells the voices apart, this step waits behind a pop-up (`js/progress.js`) with a bar in one
   segment per stage (reading the audio, finding the speech, telling the voices apart, ready),
   each as wide as its usual share of the time, and how ready the whole is. A stage that only
   reports when it ends creeps forward with the time it usually takes, so the bar keeps moving,
   and nothing on it goes back. The page under it can't be scrolled or used; the pop-up goes by
   itself when the voices are found, and its *Back* (*Voltar*) leaves the analysis running.

   Then one question: *Is this the preacher's voice?* (*Esta é a voz do pregador?*), with a play
   button for a few seconds of that voice and, under it, a smaller one for the voice Media takes
   for the interpreter. *Yes, continue* (*Sim, continuar*) keeps that guess; *No, swap* (*Não,
   trocar*) swaps the two voices; both go straight on to the review, with the cut already placed.
   When Media isn't sure which voice is which, the card says so and asks you to listen to both
   first. Coming back to this step shows the choice made, which can be swapped again (the
   review's edits then start over, since they were made on the other cut). The samples play
   from the audio already read (no download, no video seek), one at a time, starting on the tap;
   a second tap stops it.

   **When the voices can't be told apart** (they sound too much alike, or the voice job failed),
   the step says so (*Não deu para separar as vozes deste vídeo…*) and falls back to the cut by
   language, as Media worked before: *Which languages are spoken in this video?* (any of PT, EN,
   ES: the language of each piece is only looked for among these), then *Qual language te
   gustarías to keep?*, with how much of the audio each one has (with one language there is
   nothing to cut). Then the review waits behind the same pop-up while Whisper finds the language
   of each piece (getting the speech model ready, telling the languages apart, placing the
   cuts). Only this path downloads the speech model.
3. **Review**: the cut on a timeline of the whole video, like an editing app's. Above it the
   original plays, and it darkens wherever the cut leaves the picture out, so an edge that cuts
   into a word, or a stretch of the other language left in, shows up while you listen. The
   timeline has a fixed playhead in the middle; swipe it (or drag with a mouse) to scrub, tap to
   jump, pinch or use − and + to zoom. Each stretch that stays is green with a grip at each end:
   drag a grip to make the stretch longer or shorter, and it plays the moment around the new
   edge. The waveform and the label of each piece are drawn on the timeline: who speaks in it
   (*Pregador*, *Intérprete*, *Outra voz* for a third voice, *?* where no voice is clear; their
   initials where the piece is too short for the name) or, on the language fallback, its language
   and the words Whisper heard. Anything can be kept or cut:
   - tap a piece's label (under the waveform) and that piece switches between kept and cut;
   - the part under the playhead is outlined, from the nearest edge on each side; *Manter esta
     parte* / *Cortar esta parte* keeps or cuts all of it, and ✂ *Dividir* splits it at the
     playhead first, so that only one side changes (split twice to pick out a stretch);
   - ⏮ ⏭ jump to the previous and next cut and play it; *Desfazer* takes back the last change.

   Below, the **preview of the final video** plays only the stretches that stay, one after the
   other, so you can scroll down, watch, go back up and adjust until it is right. The MP4 is
   made from the same cut, and the preview sounds as the MP4 will: the same stretches, cleaned up
   by the same voice chain, with the same 12 ms fades at the joins, at the same -14 LUFS. Its sound
   comes from a 24 kHz copy of the audio (made with the analysis's, 2.9 MB a minute; the voice
   chain runs on it at 48 kHz, as in the MP4, while the 16 kHz copy the analysis reads stays as
   recorded) played through Web Audio, each stretch scheduled to start on the sample where the one
   before ends, read between its samples through a 16-tap windowed sinc. So nothing is heard
   twice, stretched or late, however slowly the phone seeks (the earlier preview, which played the
   video's own sound, did all three on an iPhone). Its level is the copy's
   loudness over the stretches that stay (ITU-R BS.1770, as loudnorm measures it, `js/level.js`),
   worked out again at each change of the cut, with a limiter on the peaks; with *Clean up the
   voice* turned off the preview takes the chain's EQ and shelf out again (their exact inverse; the
   90 Hz high-pass and the gate stay in it) and is levelled on that. Recorded and compared with the MP4 on the four test videos, the two are within 0.1 dB
   in loudness and 0.6 dB in tone from 100 Hz to 8 kHz, and their waveforms correlate at 0.99 once
   aligned. What still differs: the preview is in mono (the recording's two channels mixed; the
   MP4 keeps both), the 24 kHz copy has nothing above 12 kHz (and up to 2 dB less at 10 kHz), and
   the MP4's loudnorm rides the level slowly over a few seconds where the preview holds one level
   (80% of the time within 0.75 dB of each other, within 1.5 dB on the video that needed the most
   gain). The picture follows the sound: two muted videos take turns, the one off
   screen waiting at the next stretch, so a join is a switch rather than a seek; a picture that
   drifts is nudged back by its speed, and it never runs on into a part that is cut. Recorded, the
   preview's sound is the kept stretches sample for sample, with no gap at the joins. On an iPhone
   older than iOS 16.4 (Web Audio there is silent with the ringer off) one video plays with its own
   sound and seeks at each join: it can pause for a moment there, but repeats nothing; that sound
   is neither cleaned up nor levelled. Each tap on play wakes the audio again (Safari can say it is
   running when its clock stands still, and stops it as 'interrupted' for a call or Siri): if the
   clock still stands still a quarter of a second later it is woken once more, and after 1.5 s the
   preview plays the video's own sound instead. A video scrolled out of sight (less than a
   third of it left on screen) pauses: the preview, the finished MP4, and the original above once
   both its picture and its timeline are out of sight.

   Both players read where the video is from the frames it shows (`requestVideoFrameCallback`)
   and only seek once a video has a frame. Safari on iPhone, asked to seek before that, can leave
   the seek hanging while the video plays: the timeline then stood still, and the preview never
   jumped over the cut parts, so it looked unedited. A `#t=0.001` on the video's address makes
   Safari show the first frame before anything plays.

   **Nothing else is asked.** The cut is placed as soon as the voices are confirmed, and the review
   opens on it: Media decides every piece itself and leans towards keeping. Every piece that isn't
   the interpreter's stays: the preacher's in any language, a piece where no voice is clear, a third
   voice (someone praying from the floor, when it has a tenth of the speech or more), and a stretch
   where both are heard at once, since better a few words of the interpreter than a word of the
   preacher lost. On the language fallback the cut is placed once the languages are known, and the
   kept language is then transcribed, window by
   window, only to write its words on the timeline: the transcript never moves the cut, it waits
   while the MP4 is made, and it doesn't keep the screen on. Whisper can go round in a loop on a
   window (the same two words over and over to the window's end, seen on a phone): such a window is
   heard once more with a repetition penalty, and what still loops is cut off.

   **Edges.** An edge only ever moves outwards from the pieces that stay, so no word of the kept
   voice is cut short:
   - at a hand-off (the other voice starting with less than 0.1 s between them, where one can
     start before the other ends), as far as the kept voice is still heard. The voice's reach
     across each hand-off is traced with prints of 0.4 s every 0.1 s, from the hand-off outwards,
     while that voice beats the other (about 4 prints a hand-off: 15 minutes of sermon have about
     250 hand-offs, so about 1,000 short prints, half a minute on a phone); it reaches
     on under the other voice where they overlap, and covers a change of voice placed a little
     late. A hand-off into the kept language starts 0.05 s earlier still (a soft first consonant);
   - after the last word of a stretch, past its tail (the sound falling into the quiet) up to just
     before the next voice starts, when that is within 0.4 s (a rise of 6 dB out of the quiet);
   - an end into the other voice that is still in the middle of a sound goes on to the next dip,
     when one comes within 0.3 s that is 4 dB quieter: the kept voice's last syllable under the
     other voice's first one stays whole, and the cut falls between two sounds instead of slicing
     one.
   - a short stretch of the other voice (1.5 s or less) in the middle of one piece of the kept
     voice, with no pause either side, stays: the kept voice most likely went on under it.

   **The other voice's short sounds at the edges.** The interpreter's breath or first syllable just
   before an end, or the last syllable of what they said just after a start, is faded out of the
   sound (in the preview and in the MP4), and the picture stays as it is. That is a short sound
   (0.35 s or less from the edge) set apart from the rest by a dip of 5 dB, most of it in a piece
   that isn't kept, and none of it in the kept voice's own speech (its pieces, and as far as its
   reach was traced). It works on the edges the user moves too, and it is part of *Clean up the
   voice* (*Limpar a voz*) on the last step: with that turned off, nothing is faded. A sound that runs straight into
   the kept voice, with no dip between them, stays: it can't be taken out without part of the
   kept word. On the 94 s test sermon this finds, in the user's own cut, the three ends where an
   interpreter's sound was left (12.4 s, 68.2 s, 72.2 s) and one more of 0.08 s; on the
   automatic cut it finds none, since its edges already fall in the dips.

   **How well it cuts.** On four test sermons with an interpreter (44 s, 55 s, 46 s and 94 s; for
   two of them the truth is the user's own cut, for the others the voices marked by hand, on
   audible time), the preacher's speech cut away went from 3.5 s in all to 2.6 s, and the interpreter's
   speech left in from 16.8 s to 10.5 s, against the same cut by person with the speech found by
   its energy alone and no second pass over the voices (below). With a little noise added to the audio, four
   times, the score that weighs a second of the preacher lost as three of the interpreter kept went
   from 25.6 to 19.5 on average, and in eight such runs who is who never turned around (it did once
   while a small group of prints could be a third voice, below). The 46 s sermon is the hardest:
   the two voices are closer than in the others, the preacher switches from Portuguese to English
   for three lines (*won't you come / come like you've promised / pour out Your Spirit*) and back,
   the interpreter, caught by
   surprise, doesn't translate the first, and twice the two speak at once. All of the preacher's
   English stays, and two quiet lines that were cut before (*Só que a gente*, *Depois do quê?*) stay
   too; 0.3 s of his speech is cut, and 3.7 s of the interpreter's is left in, mostly at the edges
   of the overlaps. Leaving in a little of the interpreter is the side Media errs on: it is easy to
   cut in an editing app, and a word cut away here can't be put back there.

   **Voices.** Media tells the voices apart by how they sound, not by what they say (WeSpeaker, a
   6.7 MB voice model): the speech is cut into stretches of about 0.8 s, each gets a voice print
   (256 numbers that describe the voice, whatever the language), and the prints are grouped into
   voices. So a preacher who switches language is still one voice. A third group is a voice of its
   own only with a tenth of the speech or more: on the test sermons the smaller ones were the two
   voices at once, or one of them in another register (the 46 s sermon's English lines), never a
   third person, and kept as a voice they left the interpreter in (on the 94 s sermon, in the app,
   the line *This is what Joel is prophesying*) and once turned who is who around; their prints go
   to the nearest voice, but only by a wider margin than usual (else they are heard again with
   what is around them), so a word of the preacher's caught with the interpreter's (on the 94 s
   sermon, at 72 s) stays in. The speech is found by the energy of the sound and by Silero VAD (a 1.2 MB
   speech detector, about 0.1 s a minute), which hears the quiet lines the energy misses; a quiet
   line is cut only when its print is clearly the interpreter's, or, when only the interpreter's
   speech runs into it with no pause (the soft end of what they said), when its print is theirs as
   any other piece's is. Where a piece holds two voices with no pause between them (the
   interpreter starts as the preacher ends) it is split where the voice changes: each point is
   heard with a window before it and one after it (0.1 s apart, then 0.05 s), and the split stays
   only when the two windows clearly differ and each part, heard whole, is clearly one of the voices
   (parts of 0.6 s or more). Then each stretch of speech where the voices mix (two voices, a piece
   no voice is clear for, or one that is its voice only by a little: a piece that holds both prints
   as the louder one) is heard again frame by frame: a print of 0.8 s every 0.2 s, and the voice of each
   frame chosen so that all the frames fit their prints best, with a small cost for each change of
   voice; a piece is split where the frames' voice changes (parts of 0.4 s or more). This pass found
   most of what the first one missed where the two speak at once. It takes five prints a second
   of speech, so it keeps to 1,500 frames in all: a sermon of up to about 5 minutes is heard
   again whole; on a longer one the frames go to the stretches that need them most (the most of
   their time no voice is clear, then the most changes of voice), each at full detail. On a
   15-minute sermon (the 55 s one sixteen times over) that cut better than hearing every stretch
   again, with 40% fewer prints: about 1 s of the preacher's speech cut away and 0.6 s of the
   interpreter's left in for each 55 s. The same frames spread thinner over the whole sermon were
   tried and were worse than none, and so was skipping the stretches that seemed to need it
   least: on one test sermon that left two pieces whole and turned who is who around.

   **Who is who** comes from the rhythm of the turns: the interpreter starts almost as soon as the
   preacher stops (on the test sermons, mostly under 0.1 s), while the preacher waits a little
   before going on (mostly 0.3–0.6 s), and a turn of the preacher's is followed by one of about its length (the same
   thing said again). The card then asks to confirm. When the two clues are weak or point different
   ways, the card says Media isn't sure: on the 46 s sermon, where the interpreter left a line out,
   the guess was right but not sure. The voices are used only when they are real: each stretch
   nearer its own voice (made without it) than any other in 80% or more of cases, the voices well
   apart, and a clear voice on 70% or more of the speech. With voice prints made at random, 500
   times, the voices switched themselves off every time. Otherwise Media falls back to the cut by
   language, where Whisper names each voice's language as before (a voice whose sure pieces are 80%
   or more in one language speaks it; then a clear voice decides its pieces' language).

   The full word review that came before (every doubtful word, with Whisper's other reading and a
   field to type the right one) is kept for when the words matter again: add `?review=words` to
   the address (the language fallback only), and see [docs/word-review.md](docs/word-review.md).
4. **Done**: the MP4 (H.264 + AAC), in the shape it was recorded in: the whole picture, nothing
   cropped or added (the video goes on to an editing app, where the shape can change). Its size is
   the source's own with its short side at most 1080 (a 1080×1920 video stays 1080×1920, a 4K one
   gives 1080×1920; a smaller one is not made bigger), and the file is
   `<name>_sem-interprete.mp4` (`_no-interpreter` with the page in English, `_sin-interprete` in
   Spanish; `<name>_<LANGUAGE>.mp4` on the language fallback). The video is made by itself when
   the step opens, and made again whenever what it was made from changes (the cut, who is who or
   the language, the voice option), and each video made is downloaded by itself, once: going back
   and coming here again with nothing changed doesn't download it again, and a line under it says
   the download started (*Download MP4* is still there for when the browser held it back). A
   video that isn't the cut as it is now is never offered, so going back to fix an edge and coming
   here again downloads the fixed one. The audio is cut with 12 ms fades so the joins
   don't click, lightly cleaned up (rumble filter, a gentle EQ and noise gate; can be turned off)
   and brought to -14 LUFS.

## How it works

| part | does | runs on |
|---|---|---|
| `js/segment.js` | speech regions and short pieces from the audio energy, and the quiet speech Silero VAD hears beside them | worker |
| `js/asr-core.js` | Whisper (transformers.js; small on computers, base on phones): language of each piece, the kept language's words with timings, how sure it was of each word (and, for the word review, its best other reading) | worker (WebGPU when it has fp16, else wasm; always wasm on phones) |
| `js/asr-core.js` (voices) | a WeSpeaker voice print of a stretch of audio (256 numbers), with a model of its own that is let go of once the prints are made; Silero VAD's speech probability every 32 ms (`models/silero-vad-6.3/`) | worker (wasm) |
| `js/voices.js` | who speaks when: groups the prints into voices, splits a piece where the voice changes with no pause, hears the stretches where the voices mix again frame by frame, traces each voice's reach across the hand-offs, checks that the voices are real (`findVoices`, `relabel`, `edgeReach`, worker); who is the preacher and who the interpreter, from the rhythm of the turns (`findRoles`), and the pieces the cut by person keeps (`personKeep`, page); on the language fallback, names each voice's language (`voiceLangs`, page) | worker, page |
| `js/analyze.js` | builds the cut and places its edges outwards so the kept voice's words stay whole (`buildBlocks`, `bridge`, `placeEdges`), fades out the other voice's short sounds at the edges (`quietEdges`), and, on the language fallback, calibrates the language scores on the video itself | page |
| `js/editor.js` | the review step: the timeline (canvas), the grips, the darkened original and the preview of the result; the edits are kept as a list on top of the automatic cut (`applyEdits` in `js/analyze.js`) | page |
| `js/ffmpeg.js` | ffmpeg.wasm: the 16 kHz audio the analysis reads, and the preview's 24 kHz copy cleaned up as the final audio is; the final audio (voice clean-up, cut with short fades, two-pass loudnorm, AAC) | worker |
| `js/level.js` | the preview's level: loudness as ITU-R BS.1770 has it (K-weighting, 400 ms blocks, the two gates) over the stretches that stay, from the preview's copy; the voice chain's EQ undone, for the preview with the clean-up off | page |
| `js/formats.js`, `js/compositor.js` | the output size (the source's own shape) and the frame drawn at that size | page |
| `js/progress.js` | the analysis pop-up (over *Who's who* while the voices are found; on the language fallback, over the review until its cut is ready): its stages, their progress, the page locked under it | page |
| `js/render.js` | mediabunny: WebCodecs decode, H.264 encode and MP4 mux, streamed into a file in the site's private storage where the browser allows it (else built in memory) | page |
| `js/app.js`, `js/i18n.js`, `css/app.css` | the page, in PT, EN and ES; the steps, the bar at the bottom and the browser's history | page |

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

The first visit downloads ffmpeg (about 7 MB compressed) and what the cut by person needs: about
8 MB (WeSpeaker's voice model, 6.7 MB, Silero VAD, 1.2 MB, and Transformers.js). The browser keeps
them, so later visits start at once. The speech model is downloaded only on the language fallback,
when the voices can't be told apart: on computers Whisper small (about 250 MB; 320 MB on WebGPU);
phones get Whisper base (about 80 MB), which puts about twice as many pieces in the wrong language
and marks more words red, but small does not fit in a phone's memory.

**Phones.** A browser tab on an iPhone gets about 2 GB before iOS closes it, so on phones and
tablets the page:

- restarts the speech worker every 120 pieces of the language step and after every transcript
  window (ONNX Runtime's memory only grows while a worker lives; a restart costs a few seconds);
- keeps a copy of the 16 kHz audio on disk (Cache Storage) while it works, so that a new speech
  worker can take over from one that stops;
- tries a job again (the audio's pieces, the voices, a batch of the language step, a transcript
  window) when its worker crashed, couldn't get its memory ("RangeError: Out of memory": iOS can take a moment
  to take back the memory of the worker before) or lost a download: after a pause (1.5, 3, then
  4.5 s) a new worker tries, up to four times in all, the last two on one thread (slower, much less
  memory), before the error is shown (a transcript that fails is left out quietly: it only writes
  the words on the timeline; the voices are tried three times, and if they still fail the video
  goes to the language fallback, which says the voices couldn't be analysed just now). A transcript window whose words had already come is not run again.
  The worker also tries the download of Transformers.js three times;
- closes ffmpeg once the audio is read, and both ffmpeg and the speech worker before the video is
  encoded;
- streams the output into a file instead of memory (Safari 26 and later);
- keeps the screen on while it works (the page must stay open and in front).

Tested in Playwright's WebKit with an iPhone profile (WebKit is the engine of Safari) and in
Chromium, with the models served from a local copy. The cut by person went through to the finished
MP4 on the four test sermons (44, 55, 46 and 94 s) and a 4-minute one, in Portuguese, English and
Spanish; on the 46-second one every English line of the preacher is in the MP4. On a computer the
who card is up 41–45 s after a 94-second video is in, and the MP4 is done at 69–73 s, against
71–72 s and 104–105 s for the cut by language before it (which also downloaded 246 MB of Whisper
the first time). A 4-minute video takes 70–72 s and 128–133 s (before: 137–139 s and 203–210 s),
and a 15-minute one about 2¾ and 6½ minutes. A worker made to crash, a voice model that fails to
download (three tries, then the cut by language), a second video dropped in while the first is
analysed, a video with no speech and one with no sound each have their own test, as do the
samples on the who card in WebKit (one after the other, and the WAV way of older iPhones).
Earlier releases were also tested under a 2 GB memory cap, with the browser's back and forward,
an edit after the download, the review step's tools, and the preview's sound and picture compared
with the cut, sample for sample.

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
- Speech detection: [Silero VAD](https://github.com/snakers4/silero-vad) (MIT).
- Voices: [WeSpeaker](https://github.com/wenet-e2e/wespeaker) ResNet34 trained on VoxCeleb
  (`wespeaker-voxceleb-resnet34-LM`, licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)),
  converted to ONNX by `onnx-community`.
- Audio: [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) (MIT wrapper, vendored in
  `vendor/ffmpeg/`; the core bundles FFmpeg, LGPL/GPL).
- Video: [mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0).
- Fonts: Inter Tight and Literata, under the SIL Open Font License, texts in
  `assets/fonts/LICENSES/`.
- © 2026 Matheus Ivanesciuc.
