#!/usr/bin/env python3
"""Draws assets/og.png, the 1200x630 link preview, in the page's sage_forest look: the deep-forest
panel lit by a mint glow from the top right, the Media mark, an Inter Tight headline with its
second line in mint, a Literata lead and three pill labels.

    STUDIO=/path/to/studio python3 tools/build_og.py
"""
import json
import os
from pathlib import Path

import numpy as np
from fontTools.ttLib import TTFont
from PIL import Image, ImageDraw, ImageFont

APP = Path(__file__).resolve().parents[1]


def find_studio(app):
    """The studio repo, which holds brand/ and the video-editor skill. Set STUDIO=/path/to/it, or
    keep a checkout of it next to this repo (../zion or ../studio)."""
    for p in [os.environ.get('STUDIO'), os.path.join(app, '..', '..'), os.path.join(app, '..', 'zion'),
              os.path.join(app, '..', 'studio')]:
        if p and os.path.isfile(os.path.join(p, 'brand', 'tokens.json')):
            return os.path.abspath(p)
    raise SystemExit('Brand kit not found: run with STUDIO=/path/to/the studio repo (the one with brand/).')


REPO = Path(find_studio(str(APP)))
FONTS = REPO / 'brand' / 'fonts'
C = json.loads((REPO / 'brand' / 'tokens.json').read_text())['colors']


def rgb(name):
    v = C[name]
    v = v['hex'] if isinstance(v, dict) else v
    v = v.lstrip('#')
    return tuple(int(v[i:i + 2], 16) for i in (0, 2, 4))


W, H = 1200, 630
DEEP, MINT, ON_DEEP, ON_DEEP_MUT = rgb('deep_forest'), rgb('mint'), rgb('on_deep'), rgb('on_deep_muted')
# the page's band: radial-gradient(70% 150% at 100% 0%, mint 0, mint_glow 12%, jade 26%, emerald 44%, deep_forest 82%)
BAND = [(0, 'mint'), (.12, 'mint_glow'), (.26, 'jade'), (.44, 'emerald'), (.82, 'deep_forest')]


def band(w, h, rx=.7, ry=1.5):
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)
    t = np.sqrt(((x - w) / (rx * w)) ** 2 + (y / (ry * h)) ** 2)
    out = np.zeros((h, w, 3), np.float32)
    stops = [(p, np.array(rgb(n), np.float32)) for p, n in BAND]
    for c in range(3):
        out[..., c] = np.interp(t, [p for p, _ in stops], [v[c] for _, v in stops])
    out += np.random.default_rng(7).normal(0, .9, out.shape)  # a little noise against banding
    return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8))


def font(name, size, axes=None):
    f = ImageFont.truetype(str(FONTS / name), size)
    if axes:
        f.set_variation_by_axes(axes)
    return f


class Kerning:
    """Pair kerning from a font's GPOS 'kern' lookups, in em. Pillow without libraqm draws no
    kerning, and drawing glyph by glyph (for letter-spacing) would lose it anyway."""

    def __init__(self, path):
        f = TTFont(str(path))
        self.upm, self.cmap = f['head'].unitsPerEm, f.getBestCmap()
        g = f['GPOS'].table
        idx = sorted({i for r in g.FeatureList.FeatureRecord if r.FeatureTag == 'kern' for i in r.Feature.LookupListIndex})
        self.subtables = []
        for i in idx:
            lk = g.LookupList.Lookup[i]
            for st in lk.SubTable:
                st = st.ExtSubTable if lk.LookupType == 9 else st
                if lk.LookupType in (2, 9) and getattr(st, 'Format', 0) in (1, 2):
                    self.subtables.append(st)
        self.memo = {}

    def __call__(self, a, b):
        if (a, b) not in self.memo:
            self.memo[a, b] = self._find(self.cmap.get(ord(a)), self.cmap.get(ord(b))) / self.upm
        return self.memo[a, b]

    def _find(self, g1, g2):
        if not g1 or not g2:
            return 0
        for st in self.subtables:
            cov = st.Coverage.glyphs
            if g1 not in cov:
                continue
            if st.Format == 1:
                for r in st.PairSet[cov.index(g1)].PairValueRecord:
                    if r.SecondGlyph == g2:
                        return getattr(r.Value1, 'XAdvance', 0) or 0
            else:
                c1, c2 = st.ClassDef1.classDefs.get(g1, 0), st.ClassDef2.classDefs.get(g2, 0)
                v = st.Class1Record[c1].Class2Record[c2].Value1
                if v is not None and getattr(v, 'XAdvance', 0):
                    return v.XAdvance
        return 0


KERN = {}


def tracked(d, xy, text, f, fill, track=0.0):
    """Text with CSS-like letter-spacing (in em) and pair kerning, drawn glyph by glyph; returns
    the end x."""
    kern = KERN.setdefault(f.path, Kerning(f.path))
    x, y = xy
    for i, ch in enumerate(text):
        d.text((x, y), ch, font=f, fill=fill)
        x += f.getlength(ch) + track * f.size
        if i + 1 < len(text):
            x += kern(ch, text[i + 1]) * f.size
    return x


def mark(size):
    """The page's mark: a rounded square in the band gradient with four sound bars."""
    k = 4  # drawn large, scaled down for clean edges
    s = size * k
    m = Image.new('L', (s, s), 0)
    ImageDraw.Draw(m).rounded_rectangle((0, 0, s - 1, s - 1), radius=9 / 32 * s, fill=255)
    im = band(s, s, rx=1.3, ry=1.3).convert('RGBA')
    im.putalpha(m)
    d = ImageDraw.Draw(im)
    u = s / 32
    for x, y, h, a in [(7, 12, 8, 255), (12.5, 8, 16, 255), (18, 13, 6, 115), (23, 10, 12, 115)]:
        bar = Image.new('RGBA', (s, s), (0, 0, 0, 0))
        ImageDraw.Draw(bar).rounded_rectangle((x * u, y * u, (x + 3) * u, (y + h) * u), radius=1.5 * u, fill=(255, 255, 255, a))
        im.alpha_composite(bar)
    return im.resize((size, size), Image.LANCZOS)


def main():
    img = band(W, H).convert('RGBA')
    d = ImageDraw.Draw(img)

    # mark + wordmark
    x0, y0 = 72, 60
    img.alpha_composite(mark(46), (x0, y0))
    tracked(d, (x0 + 60, y0 + 7), 'Media', font('InterTight-SemiBold.ttf', 29), (255, 255, 255), -.02)

    # kicker, headline (second line in mint), lead
    tracked(d, (x0, 164), 'REMOVE O INTÉRPRETE', font('InterTight-Medium.ttf', 17), (222, 245, 233), .2)
    head = font('InterTight-SemiBold.ttf', 100)
    tracked(d, (x0 - 4, 214), 'Hey Media Team,', font('InterTight-SemiBold.ttf', 70), (255, 255, 255), -.05)
    tracked(d, (x0 - 5, 294), 'who se queda no vídeo?', head, MINT, -.05)
    lead = font('Literata-latin.woff2', 27, axes=[24, 400])
    d.text((x0, 470), 'Envie a pregação com intérprete e baixe o', font=lead, fill=ON_DEEP)
    d.text((x0, 506), 'vídeo só com a voz do pregador.', font=lead, fill=ON_DEEP)

    # pill labels, bottom right
    pf = font('InterTight-SemiBold.ttf', 18)
    pills = Image.new('RGBA', (W, H), (0, 0, 0, 0))  # translucent, so drawn on their own layer
    pd = ImageDraw.Draw(pills)
    x = W - 72
    for label in reversed(['PT · EN · ES', 'No navegador', 'Grátis']):
        w = pf.getlength(label) + 40
        pd.rounded_rectangle((x - w, 552, x, 594), radius=21, fill=(255, 255, 255, 34), outline=(255, 255, 255, 80), width=1)
        pd.text((x - w + 20, 562), label, font=pf, fill=(255, 255, 255, 255))
        x -= w + 10
    img.alpha_composite(pills)

    out = APP / 'assets' / 'og.png'
    img.convert('RGB').save(out, optimize=True)
    print(out, img.size)


if __name__ == '__main__':
    main()
