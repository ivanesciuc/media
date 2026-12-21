# @ffmpeg/ffmpeg 0.12.15 (vendored)

The ESM build of [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm)'s JavaScript wrapper,
copied unchanged from `@ffmpeg/ffmpeg@0.12.15/dist/esm`. It lives here because its worker must be
served from the page's own origin. The ffmpeg core (`@ffmpeg/core@0.12.10`, about 32 MB of wasm)
is not vendored: `js/ffmpeg.js` fetches it from jsDelivr.

Licence: MIT (the npm package declares it but ships no LICENSE file; the text is below).

```
MIT License

Copyright (c) 2019 Jerome Wu

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The core build bundles FFmpeg itself, which is LGPL/GPL software; see
https://github.com/ffmpegwasm/ffmpeg.wasm for its licence and source.
