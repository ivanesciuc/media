// One output frame: the upright source framed to the output size, either cropped to fill it or
// shown whole over a blurred copy of itself. The result is on `out`, which the encoder reads.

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
    this.bg = canvas(Math.max(8, Math.round(W / 20)), Math.max(8, Math.round(H / 20)));
    this.bgctx = this.bg.getContext('2d', { alpha: false });
    this.out = canvas(W, H);
    this.octx = this.out.getContext('2d', { alpha: false });
  }

  /**
   * Draws the framed frame on `out`. `img` is an upright CanvasImageSource with width/height
   * (or pass sw/sh); frame = {mode: 'fill' | 'blur', x, y, zoom}.
   */
  frame(img, frame = {}, sw = img.width, sh = img.height) {
    const { W, H, octx: o } = this;
    if (frame.mode === 'blur') {
      const bw = this.bg.width, bh = this.bg.height;
      const r = cropRect(sw, sh, bw, bh, 0.5, 0.5, 1);
      this.bgctx.drawImage(img, r.x, r.y, r.w, r.h, 0, 0, bw, bh);
      o.imageSmoothingQuality = 'high';
      o.drawImage(this.bg, 0, 0, W, H);
      o.fillStyle = 'rgba(0,0,0,0.38)';
      o.fillRect(0, 0, W, H);
      const k = Math.min(W / sw, H / sh);
      const dw = sw * k, dh = sh * k;
      o.drawImage(img, 0, 0, sw, sh, (W - dw) / 2, (H - dh) / 2, dw, dh);
    } else {
      const r = cropRect(sw, sh, W, H, frame.x ?? 0.5, frame.y ?? 0.5, frame.zoom || 1);
      o.drawImage(img, r.x, r.y, r.w, r.h, 0, 0, W, H);
    }
    return this.out;
  }
}
