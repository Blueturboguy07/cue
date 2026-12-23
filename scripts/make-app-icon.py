#!/usr/bin/env python3
"""Render cue's app icon and write the files that electron-builder reads from build-resources/.

The icon is the word "cue" in white on a graphite tile, with one blue dot after it (the cue light). It follows the
tray image (scripts/make-tray-glyphs.py): the plain word in Helvetica Bold. The tile has the colour of cue's panels
and the dot has cue's accent blue (--accent, #3C83F5). It uses no drawing of another product.

Run on a Mac with Pillow (iconutil makes the .icns): python3 scripts/make-app-icon.py

Writes build-resources/:
  icon.icns          macOS: the tile is 824 px inside a 1024 px canvas (the macOS icon grid), with a soft shadow
  icon.ico           Windows: 16, 24, 32, 48, 64, 128, 256 px; the tile fills the canvas
  icons/<n>x<n>.png  Linux: 16 ... 512 px; the tile fills the canvas
Each size is drawn for that size (4x larger, then scaled down). Small sizes get a larger word, and the 16 px
image has no dot, so the word stays readable.
"""
import math
import os
import shutil
import subprocess
import sys
import tempfile

from PIL import Image, ImageDraw, ImageFilter, ImageFont

FONT = ("/System/Library/Fonts/Helvetica.ttc", 1)  # Helvetica Bold, as in the tray image
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "build-resources")
SS = 4  # supersampling
TILE_TOP = (94, 95, 103)
TILE_BOTTOM = (54, 55, 61)
WHITE = (255, 255, 255)
BLUE = (60, 131, 245)  # --accent


def word_rule(size):
    """(font size as a part of the tile width, draw the dot) for an image of `size` px."""
    if size >= 128:
        return 0.40, True
    if size >= 48:
        return 0.43, True
    if size >= 24:
        return 0.46, True
    return 0.50, False


def squircle_mask(size, box, n=5.0):
    """A superellipse (the rounded shape of macOS icons) as an L mask."""
    big = Image.new("L", (size * SS, size * SS), 0)
    x0, y0, x1, y1 = [v * SS for v in box]
    cx, cy, a, b = (x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2
    pts = []
    for i in range(720):
        t = 2 * math.pi * i / 720
        c, s = math.cos(t), math.sin(t)
        pts.append((cx + a * math.copysign(abs(c) ** (2 / n), c), cy + b * math.copysign(abs(s) ** (2 / n), s)))
    ImageDraw.Draw(big).polygon(pts, fill=255)
    return big.resize((size, size), Image.LANCZOS)


def gradient(size, box):
    img = Image.new("RGB", (size, size), TILE_TOP)
    d = ImageDraw.Draw(img)
    y0, y1 = box[1], box[3]
    for y in range(size):
        k = min(1.0, max(0.0, (y - y0) / max(1, y1 - y0)))
        d.line([(0, y), (size, y)], fill=tuple(round(TILE_TOP[i] + (TILE_BOTTOM[i] - TILE_TOP[i]) * k) for i in range(3)))
    return img


def wordmark(size, box):
    """The word "cue" and the dot, centred on the tile, as an RGBA layer."""
    frac, dot = word_rule(size)
    S = size * SS
    layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    tile_w = (box[2] - box[0]) * SS
    cx, cy = (box[0] + box[2]) / 2 * SS, (box[1] + box[3]) / 2 * SS
    font_px = round(tile_w * frac)
    font = ImageFont.truetype(FONT[0], font_px, index=FONT[1])
    x0, y0, x1, y1 = d.textbbox((0, 0), "cue", font=font)
    tw, th = x1 - x0, y1 - y0
    dot_d = round(font_px * 0.165) if dot else 0
    gap = round(font_px * 0.055) if dot else 0
    left = cx - (tw + gap + dot_d) / 2
    top = cy - th / 2
    d.text((left - x0, top - y0), "cue", font=font, fill=WHITE + (255,))
    if dot:
        dx = left + tw + gap
        bottom = top + th - round(font_px * 0.012)  # the word has no descender: its bottom is the baseline
        d.ellipse([dx, bottom - dot_d, dx + dot_d, bottom], fill=BLUE + (255,))
    return layer.resize((size, size), Image.LANCZOS)


def render(size, box, shadow):
    mask = squircle_mask(size, box)
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    if shadow:
        sh = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        sh.paste((0, 0, 0, 90), (0, round(size * 0.012)), mask)
        out = Image.alpha_composite(out, sh.filter(ImageFilter.GaussianBlur(size * 0.02)))
    tile = gradient(size, box).convert("RGBA")
    if size >= 64:  # a thin light line inside the top edge, like the edge of cue's panels
        step = max(1, size // 340)
        inner = squircle_mask(size, (box[0], box[1] + step, box[2], box[3] + step))
        tile = Image.composite(tile, Image.alpha_composite(tile, Image.new("RGBA", (size, size), (255, 255, 255, 46))), inner)
    tile.putalpha(mask)
    out = Image.alpha_composite(out, tile)
    return Image.alpha_composite(out, wordmark(size, box))


def mac(size):
    """macOS grid: a 824 px tile in a 1024 px canvas. Under 64 px the margin is 1-2 px, so the word has room."""
    m = round(size * 100 / 1024) if size >= 64 else (2 if size >= 32 else 1)
    return render(size, (m, m, size - m, size - m), shadow=size >= 64)


def full(size):
    m = round(size * 16 / 1024)
    return render(size, (m, m, size - m, size - m), shadow=False)


def main():
    os.makedirs(os.path.join(OUT, "icons"), exist_ok=True)

    # macOS .icns
    tmp = tempfile.mkdtemp()
    iconset = os.path.join(tmp, "icon.iconset")
    os.makedirs(iconset)
    for pt in (16, 32, 128, 256, 512):
        mac(pt).save(os.path.join(iconset, f"icon_{pt}x{pt}.png"))
        mac(pt * 2).save(os.path.join(iconset, f"icon_{pt}x{pt}@2x.png"))
    subprocess.run(["iconutil", "-c", "icns", iconset, "-o", os.path.join(OUT, "icon.icns")], check=True)
    shutil.rmtree(tmp)

    # Windows .ico: each size is its own drawing
    sizes = (16, 24, 32, 48, 64, 128, 256)
    images = {s: full(s) for s in sizes}
    images[256].save(os.path.join(OUT, "icon.ico"), format="ICO", sizes=[(s, s) for s in sizes],
                     append_images=[images[s] for s in sizes if s != 256])

    # Linux PNG set
    for s in (16, 24, 32, 48, 64, 128, 256, 512):
        full(s).save(os.path.join(OUT, "icons", f"{s}x{s}.png"))

    for root, _, files in os.walk(OUT):
        for f in sorted(files):
            if f.startswith("icon") or root.endswith("icons"):
                p = os.path.join(root, f)
                print(os.path.relpath(p, OUT), os.path.getsize(p), "bytes")


if __name__ == "__main__":
    sys.exit(main())
