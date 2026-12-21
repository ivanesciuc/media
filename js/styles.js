// Formats and caption styles offered by the page. The caption settings themselves come from the
// video-editor skill (brand-data.js, generated); this file adds names, blurbs and the look of each.
import { STYLE_DATA } from './brand-data.js';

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

export const STYLES = [
  {
    id: 'clip', ...STYLE_DATA.clip,
    name: 'Clip',
    blurb: { pt: 'Legenda amarela gigante, palavra-chave em itálico', en: 'Big yellow captions, italic keyword', es: 'Subtítulo amarillo gigante, palabra clave en itálica' },
    look: { lut: 'clip_natural' },
  },
  {
    id: 'stage', ...STYLE_DATA.stage,
    name: 'Stage',
    blurb: { pt: 'Documental limpo, legenda pequena', en: 'Clean documentary, small captions', es: 'Documental limpio, subtítulo pequeño' },
    look: { lut: 'stage_clean' },
  },
  {
    id: 'convocacao', ...STYLE_DATA.convocacao,
    name: 'Convocação',
    blurb: { pt: 'Palco escuro, palavras empilhadas em branco e vermelho', en: 'Dark stage, stacked words in white and red', es: 'Escenario oscuro, palabras apiladas en blanco y rojo' },
    look: { lut: 'convocacao_dark', vignette: 0.25 },
  },
  {
    id: 'altar', ...STYLE_DATA.altar,
    name: 'Altar',
    blurb: { pt: 'Cinema escuro, palavra-chave vermelha gigante', en: 'Dark cinema, giant red keyword', es: 'Cine oscuro, palabra clave roja gigante' },
    look: { lut: 'altar_lowkey', vignette: 0.45 },
  },
  {
    id: 'hangout', ...STYLE_DATA.hangout,
    name: 'Hangout',
    blurb: { pt: 'Filme quente, palavras surgindo uma a uma', en: 'Warm film, words appear one by one', es: 'Película cálida, palabras que aparecen una a una' },
    look: { lut: 'hangout_warm', gate: true },
  },
  {
    id: 'none', captions: null, grade: null,
    name: { pt: 'Só o corte', en: 'Just the cut', es: 'Solo el corte' },
    blurb: { pt: 'Sem legenda, cores originais', en: 'No captions, original colours', es: 'Sin subtítulos, colores originales' },
    look: { lut: null },
  },
];

export const styleById = id => STYLES.find(s => s.id === id);

/** Keyword styles mark one word per thought; the others only use the user's picks. */
export const usesKeywords = st => !!st.captions && ('emphasis_font' in st.captions || 'emphasis_color' in st.captions);
