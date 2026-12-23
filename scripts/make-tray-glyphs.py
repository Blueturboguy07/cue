#!/usr/bin/env python3
"""Render cue's tray / menu bar image: the plain word "cue" as a one-colour text glyph (owner D1, Dec 12 2026:
no drawing, no new logo). Run on a Mac with Pillow: python3 scripts/make-tray-glyphs.py

Writes src/tray/:
  cueTemplate.png, cueTemplate@2x.png   macOS menu bar: black + alpha; macOS tints a template image itself
  cue-white.png,  cue-white@2x.png      Windows / Linux tray on a dark taskbar or panel (16 / 32 px square)
  cue-black.png,  cue-black@2x.png      Windows / Linux tray on a light taskbar or panel
Each image is drawn 4x larger and scaled down, so the edges are smooth.
"""
import os
from PIL import Image, ImageDraw, ImageFont

FONT = ("/System/Library/Fonts/Helvetica.ttc", 1)  # Helvetica Bold
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "tray")
SS = 4  # supersampling


def glyph(height, width, font_px, color):
    """The word "cue", centred, in `color`, on a transparent width x height canvas (width None = fit)."""
    font = ImageFont.truetype(FONT[0], font_px * SS, index=FONT[1])
    probe = ImageDraw.Draw(Image.new("L", (1, 1)))
    x0, y0, x1, y1 = probe.textbbox((0, 0), "cue", font=font)
    tw, th = x1 - x0, y1 - y0
    w = (width or (tw // SS + 2)) * SS
    h = height * SS
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).text(((w - tw) // 2 - x0, (h - th) // 2 - y0), "cue", font=font, fill=255)
    mask = mask.resize((w // SS, h // SS), Image.LANCZOS)
    img = Image.new("RGBA", mask.size, color + (0,))
    img.putalpha(mask)
    return img


def main():
    os.makedirs(OUT, exist_ok=True)
    for scale, suffix in ((1, ""), (2, "@2x")):
        glyph(16 * scale, None, 14 * scale, (0, 0, 0)).save(os.path.join(OUT, f"cueTemplate{suffix}.png"))
        for name, color in (("white", (255, 255, 255)), ("black", (0, 0, 0))):
            glyph(16 * scale, 16 * scale, 9 * scale, color).save(os.path.join(OUT, f"cue-{name}{suffix}.png"))
    for f in sorted(os.listdir(OUT)):
        im = Image.open(os.path.join(OUT, f))
        print(f, im.size)


if __name__ == "__main__":
    main()
