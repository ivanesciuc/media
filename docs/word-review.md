# The word review (kept for later)

Until December 2026 the text step of Media was a full word review: every word Whisper was unsure
of turned red, and a tap opened a pop-up that played the moment and offered the two likeliest
readings plus a field to type the right one. Media only cuts a video down to one language, so the
exact words don't change the output, and the default review now asks only what changes the cut
(see "The review now" below). The word review is kept because it will matter again as soon as
Media makes anything from the words, such as captions or a transcript to download.

## Use it now

Add `?review=words` to the address:

```
https://ivanesciuc.github.io/media/?review=words
```

Everything else stays the same: the same languages, the same cut and the same export. The
answers to word doubts change only the text on the page (they are kept in `S.fixes`, keyed by the
index of the first word).

## Make it the default again

In `js/app.js`, change the line that sets `WORDS` to `const WORDS = true;` (or invert the test, so
that `?review=language` gives the language review). The hint text above the transcript follows
the switch on its own (`textHintWords` in `js/i18n.js`).

## The version where it was the default

Commit `c5bdf60` ("Make Media work in Safari and on iPhones", full id `c5bdf602017ea47a30d738c40e288917dc789ffc`) on
`main` is the last version where the word review was what everyone got. Open the site as it was then
with:

```bash
git checkout c5bdf60
python3 -m http.server 8000   # then http://localhost:8000/
```

## How it works

| step | where | what |
|---|---|---|
| how sure Whisper was of each word | `scoreWords` in `js/asr-core.js` (worker) | One decoder pass over the window's own transcript, with the probability Whisper gives each word (the product of its tokens'). Runs in both reviews. |
| which words are doubts | `weakGroups` in `js/analyze.js` | Next-to-each-other words under 0.4 (`WEAK` in `js/app.js`), in the same block, with at least one letter, outside pieces whose language is itself in doubt. `wi` is the least sure word of the run. |
| the other reading | `alternatives` in `js/asr-core.js`, called from `js/worker.js` | For each doubt, the best other token sequence Whisper would have written at the least sure word (reuses the scoring pass's hidden states in `ctx.hs`). Only runs when the page sends `alts: true`, i.e. in the word review: on the 55-second test sermon it added about 4 s on a computer and 9 s on a phone. |
| red text | `wrapDoubt(G, 'word')` in `js/app.js` | Wraps the words in a `.doubt.word` span holding the record `{kind: 'word', from, to, wi, heard, alts, fixed}`. |
| suggestions | `onAlts`, `tidyAlt` | The whole doubtful stretch with the least sure word swapped for the suggestion, punctuation kept, stray quotes removed. |
| pop-up | `fillPop` (the `kind === 'word'` branch), `placePop`, `playClip` | Video thumbnail, "Listen again", the heard reading and the best other one as buttons, and a field to type the right one. It sits right above the red text and follows it while Whisper keeps writing. Plays from 0.8 s before to 0.5 s after the words. |
| answer | `resolveWord` | Replaces the red text with the answer and stores it in `S.fixes`. |

Pieces whose language is in doubt ask keep or cut in both reviews (`settlePieces`, `resolveKeep`).

## The review now

The default review step is a timeline editor (`js/editor.js`, December 2026): the whole video on
a timeline, with the original above it darkened where the cut leaves it out, grips to move the
edges of each stretch that stays, and a preview of the result below. With `?review=words` the text
with the word doubts is shown above the editor, which is still there.

Since then the default review asks nothing at all (see the README): the cut keeps whatever is
unclear and places its edges by the voices, and the transcript only writes the words on the
timeline. Before that, the words only had to be roughly right (what matters is where each
language starts and ends), so the default review asked, in red on the timeline:

- about a whole phrase whose language is unclear (keep or cut), as before; and
- about a word Whisper was unsure of only when the speech just before it and just after it are in
  different languages (`atHandoff`, then in `js/analyze.js`): a word at a hand-off, which could belong
  to either voice. Between two words of one language it is let go. A "cut" answer drops the word,
  and everything between it and the other language, at the quietest moment next to it
  (`dropSpan`, `dropRanges`).

On the 55-second test sermon this asked 8 questions instead of 9 on a computer and 13 instead of
22 on a phone (where the smaller model is unsure of many more words).

Why the "same language on both sides" rule is applied to words and not to whole phrases: in an
interpreted sermon a short phrase in one language between two in the other is the normal pattern
(speaker, interpreter, speaker, ...). On the test sermon the rule would have cut real Portuguese
phrases without asking, such as "toda carne" between two English lines.
