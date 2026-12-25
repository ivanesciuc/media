// The usual shapes (to name the shape of the video, 9:16 and so on) and the output size: the page
// keeps the shape the video was recorded in (`orig`); the others are kept for when a shape can be
// picked again.

export const FORMATS = [
  { id: '9x16', w: 9, h: 16, use: { pt: 'Reels · TikTok · Shorts', en: 'Reels · TikTok · Shorts', es: 'Reels · TikTok · Shorts' } },
  { id: '4x5', w: 4, h: 5, use: { pt: 'Feed', en: 'Feed', es: 'Feed' } },
  { id: '1x1', w: 1, h: 1, use: { pt: 'Quadrado', en: 'Square', es: 'Cuadrado' } },
  { id: '3x4', w: 3, h: 4, use: { pt: 'Retrato', en: 'Portrait', es: 'Retrato' } },
  { id: '2x3', w: 2, h: 3, use: { pt: 'Pinterest', en: 'Pinterest', es: 'Pinterest' } },
  { id: '4x3', w: 4, h: 3, use: { pt: 'Clássico', en: 'Classic', es: 'Clásico' } },
  { id: '16x9', w: 16, h: 9, use: { pt: 'YouTube · TV', en: 'YouTube · TV', es: 'YouTube · TV' } },
  { id: '21x9', w: 21, h: 9, use: { pt: 'Cinema', en: 'Cinema', es: 'Cine' } },
  { id: 'orig', w: 0, h: 0, use: { pt: 'Como foi gravado', en: 'As recorded', es: 'Como se grabó' } },
];

const even = v => Math.max(2, Math.round(v / 2) * 2);

/** Output size: the short side is `short` px (1080), the long side follows the ratio. */
export function outputSize(fmt, srcW, srcH, short = 1080) {
  let w = fmt.w, h = fmt.h;
  if (!w) { w = srcW; h = srcH; short = Math.min(short, Math.min(srcW, srcH)); }
  return w <= h ? { W: even(short), H: even(short * h / w) } : { W: even(short * w / h), H: even(short) };
}
