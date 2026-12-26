# Silero VAD

`onnx/model.onnx` is `silero_vad_16k_sequence.onnx` from the
[silero-vad](https://github.com/snakers4/silero-vad) package, version 6.3, unchanged
(Silero Team, MIT licence, see `LICENSE`). It takes 16 kHz audio as frames of 512 samples with
64 samples of context (`input` [n, 576], `h`, `c` [1, 1, 128]) and returns a speech probability
for each frame (`speech_probs`) in one call. Media uses it beside the energy curve to find speech,
quiet speech included (js/segment.js, js/asr-core.js).

The folder is named for the version: Transformers.js keeps the file in the browser's cache under
its address and doesn't ask for it again, so a new model goes in a folder of a new name (and
`VAD_MODEL` in js/asr-core.js follows it).
