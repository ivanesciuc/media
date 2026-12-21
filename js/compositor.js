// One output frame: frame the upright source (crop to fill, or fit over a blurred copy), grade it
// with the style's 33^3 LUT on the GPU (WebGL2), add the style's vignette or film gate, and leave
// the result on `out`, a 2D canvas the captions are drawn on and the encoder reads from.

const VS = `#version 300 es
in vec2 p; out vec2 uv;
void main() { uv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
const FS = `#version 300 es
precision highp float; precision highp sampler3D;
uniform sampler2D img; uniform sampler3D lut; uniform float useLut, vig, aspect;
in vec2 uv; out vec4 o;
void main() {
  vec3 c = texture(img, uv).rgb;
  if (useLut > 0.5) c = texture(lut, c * (32.0 / 33.0) + 0.5 / 33.0).rgb;
  if (vig > 0.0) {
    vec2 d = (uv - 0.5) * vec2(aspect, 1.0);
    float r = length(d) / length(vec2(0.5 * aspect, 0.5));
    c *= mix(1.0, smoothstep(1.2, 0.3, r), vig);
  }
  o = vec4(c, 1.0);
}`;

const lutCache = new Map();
const LUTS = new URL('../assets/luts/', import.meta.url).href;
export async function loadLut(name, base = LUTS) {
  if (!lutCache.has(name)) lutCache.set(name, fetch(`${base}${name}.bin`).then(r => { if (!r.ok) throw new Error('LUT ' + name); return r.arrayBuffer(); }).then(b => new Uint8Array(b)));
  return lutCache.get(name);
}

const canvas = (w, h) => {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
};

/** Source rectangle (in the upright source) that fills a W x H frame, moved by framing x/y (0-1). */
export function cropRect(sw, sh, W, H, fx = 0.5, fy = 0.5, zoom = 1) {
  const a = W / H;
  let cw = sw, ch = sw / a;
  if (ch > sh) { ch = sh; cw = sh * a; }
  cw /= zoom; ch /= zoom;
  return { x: (sw - cw) * fx, y: (sh - ch) * fy, w: cw, h: ch };
}

export class Compositor {
  constructor(W, H) {
    this.W = W; this.H = H;
    this.src = canvas(W, H);
    this.sctx = this.src.getContext('2d', { alpha: false });
    this.bg = canvas(Math.max(8, Math.round(W / 20)), Math.max(8, Math.round(H / 20)));
    this.bgctx = this.bg.getContext('2d', { alpha: false });
    this.out = canvas(W, H);
    this.octx = this.out.getContext('2d', { alpha: false });
    this.look = { lut: null };
    this.gl = null;
  }

  initGL() {
    this.glc = canvas(this.W, this.H);
    const gl = this.glc.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: true, premultipliedAlpha: false });
    if (!gl) throw new Error('WebGL2 unavailable');
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(pr);
    gl.useProgram(pr);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(pr, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    this.lutTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_3D, k, v);
    gl.uniform1i(gl.getUniformLocation(pr, 'img'), 0);
    gl.uniform1i(gl.getUniformLocation(pr, 'lut'), 1);
    this.u = { useLut: gl.getUniformLocation(pr, 'useLut'), vig: gl.getUniformLocation(pr, 'vig'), aspect: gl.getUniformLocation(pr, 'aspect') };
    gl.uniform1f(this.u.aspect, this.W / this.H);
    gl.viewport(0, 0, this.W, this.H);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    this.gl = gl;
  }

  /** look = {lut: name | null, vignette: 0-1, gate: bool} */
  async setLook(look = {}) {
    this.look = { lut: null, vignette: 0, gate: false, ...look };
    if (!this.look.lut && !this.look.vignette) return;
    if (!this.gl) this.initGL();
    const gl = this.gl;
    if (this.look.lut) {
      const data = await loadLut(this.look.lut);
      gl.activeTexture(gl.TEXTURE1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB8, 33, 33, 33, 0, gl.RGB, gl.UNSIGNED_BYTE, data);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    }
    gl.uniform1f(this.u.useLut, this.look.lut ? 1 : 0);
    gl.uniform1f(this.u.vig, this.look.vignette || 0);
  }

  /**
   * Draws the framed, graded frame on `out`. `img` is an upright CanvasImageSource with
   * width/height (or pass sw/sh); frame = {mode: 'fill' | 'blur', x, y, zoom}.
   */
  frame(img, frame = {}, sw = img.width, sh = img.height) {
    const { W, H, sctx } = this;
    if (frame.mode === 'blur') {
      const bw = this.bg.width, bh = this.bg.height;
      const r = cropRect(sw, sh, bw, bh, 0.5, 0.5, 1);
      this.bgctx.drawImage(img, r.x, r.y, r.w, r.h, 0, 0, bw, bh);
      sctx.imageSmoothingQuality = 'high';
      sctx.drawImage(this.bg, 0, 0, W, H);
      sctx.fillStyle = 'rgba(0,0,0,0.38)';
      sctx.fillRect(0, 0, W, H);
      const k = Math.min(W / sw, H / sh);
      const dw = sw * k, dh = sh * k;
      sctx.drawImage(img, 0, 0, sw, sh, (W - dw) / 2, (H - dh) / 2, dw, dh);
    } else {
      const r = cropRect(sw, sh, W, H, frame.x ?? 0.5, frame.y ?? 0.5, frame.zoom || 1);
      sctx.drawImage(img, r.x, r.y, r.w, r.h, 0, 0, W, H);
    }
    let graded = this.src;
    if (this.gl && (this.look.lut || this.look.vignette)) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.src);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      graded = this.glc;
    }
    const o = this.octx;
    if (this.look.gate) {
      // film gate: the picture sits in a rounded frame on black
      const m = Math.round(Math.min(W, H) * 0.035), rad = Math.min(W, H) * 0.045;
      o.fillStyle = '#000';
      o.fillRect(0, 0, W, H);
      o.save();
      o.beginPath();
      o.roundRect(m, m, W - 2 * m, H - 2 * m, rad);
      o.clip();
      o.drawImage(graded, 0, 0);
      o.restore();
    } else {
      o.drawImage(graded, 0, 0);
    }
    return this.out;
  }
}
