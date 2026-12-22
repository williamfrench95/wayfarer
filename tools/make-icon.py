"""Render the "eye" brand mark into Wayfarer icon files.

Usage:
    python make-icon.py
    python make-icon.py --out-dir some/dir

Requires Python 3.11+ and Pillow 12.x. No other dependencies.

Geometry follows the brand SVG (viewBox 0 0 512 512): construction circle
centre (256,256) r 150; top arc 216..324 deg, bottom arc 36..144 deg; stroke
44 bone with round caps; amber point r 28 at (256,250) lifted 6 units; below
24 px stroke 48 and point r 34 for legibility.
"""

from __future__ import annotations

import argparse
import math
from pathlib import Path

from PIL import Image, ImageDraw

DESIGN = 512.0

BG_COLOR = (12, 14, 19, 255)
BONE = (236, 233, 226, 255)
GLOW_COLOR = (240, 188, 99)
POINT_COLOR = (224, 163, 62, 255)

CX = 256.0
CY = 256.0
RADIUS = 150.0

GLOW_CX = 256.0
GLOW_CY = 250.0
GLOW_R = 72.0
GLOW_ALPHA_MAX = 102

POINT_CX = 256.0
POINT_CY = 250.0

ARC_TOP = (216.0, 324.0)
ARC_BOTTOM = (36.0, 144.0)
ARC_ENDPOINTS = (216.0, 324.0, 36.0, 144.0)


def render_master(size_px, supersample, stroke, point_radius):
    canvas_px = size_px * supersample
    scale = canvas_px / DESIGN

    img = Image.new("RGBA", (canvas_px, canvas_px), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Background: full-bleed rounded square, corners transparent.
    corner_radius = 0.22 * canvas_px
    draw.rounded_rectangle(
        [0.0, 0.0, float(canvas_px - 1), float(canvas_px - 1)],
        radius=corner_radius,
        fill=BG_COLOR,
    )

    cx = CX * scale
    cy = CY * scale
    r = RADIUS * scale
    stroke_px = max(1, int(round(stroke * scale)))

    # Pillow strokes inward from the bbox, so place the bbox at r + stroke/2
    # to centre the stroke on the construction circle and align the caps at r.
    outer = r + stroke_px / 2.0
    bbox = [cx - outer, cy - outer, cx + outer, cy + outer]

    # Two open arcs on the construction circle.
    draw.arc(bbox, start=ARC_TOP[0], end=ARC_TOP[1], fill=BONE, width=stroke_px)
    draw.arc(bbox, start=ARC_BOTTOM[0], end=ARC_BOTTOM[1], fill=BONE, width=stroke_px)

    # Round caps: filled circles at each arc endpoint.
    cap_r = stroke_px / 2.0
    for angle in ARC_ENDPOINTS:
        rad = math.radians(angle)
        ex = cx + r * math.cos(rad)
        ey = cy + r * math.sin(rad)
        draw.ellipse(
            [ex - cap_r, ey - cap_r, ex + cap_r, ey + cap_r],
            fill=BONE,
        )

    # Soft radial glow on a separate layer, drawn largest (alpha 0) to
    # smallest (alpha max) so inner ellipses overwrite outer pixels.
    glow_layer = Image.new("RGBA", (canvas_px, canvas_px), (0, 0, 0, 0))
    glow_draw = ImageDraw.Draw(glow_layer)
    gcx = GLOW_CX * scale
    gcy = GLOW_CY * scale
    gr = GLOW_R * scale
    steps = int(round(GLOW_R * supersample))
    if steps < 1:
        steps = 1
    for i in range(steps, 0, -1):
        t = i / float(steps)
        radius_i = gr * t
        alpha = int(round(GLOW_ALPHA_MAX * (1.0 - t)))
        if alpha <= 0:
            continue
        fill = (GLOW_COLOR[0], GLOW_COLOR[1], GLOW_COLOR[2], alpha)
        glow_draw.ellipse(
            [gcx - radius_i, gcy - radius_i, gcx + radius_i, gcy + radius_i],
            fill=fill,
        )
    img.alpha_composite(glow_layer)

    # Amber point, drawn last.
    pcx = POINT_CX * scale
    pcy = POINT_CY * scale
    pr = point_radius * scale
    draw.ellipse([pcx - pr, pcy - pr, pcx + pr, pcy + pr], fill=POINT_COLOR)

    if supersample > 1:
        img = img.resize((size_px, size_px), Image.Resampling.LANCZOS)

    return img


def main(argv=None):
    parser = argparse.ArgumentParser(description="Render Wayfarer icon files.")
    default_dir = Path(__file__).resolve().parent
    parser.add_argument("--out-dir", default=str(default_dir))
    args = parser.parse_args(argv)

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    master_normal = render_master(1024, 4, 44.0, 28.0)
    master_small = render_master(1024, 4, 48.0, 34.0)

    def resize_from(master, size):
        return master.resize((size, size), Image.Resampling.LANCZOS)

    img16 = resize_from(master_small, 16)
    img24 = resize_from(master_normal, 24)
    img32 = resize_from(master_normal, 32)
    img48 = resize_from(master_normal, 48)
    img64 = resize_from(master_normal, 64)
    img128 = resize_from(master_normal, 128)
    img256 = resize_from(master_normal, 256)

    written = []

    ico_path = out_dir / "wayfarer.ico"
    # Pillow's ICO writer resizes the base image for each entry in sizes
    # unless append_images supplies a frame whose size matches. We pre-render
    # 16 from the small master and the rest from the normal master so each
    # ICO frame uses the correct legibility variant.
    img256.save(
        ico_path,
        format="ICO",
        sizes=[
            (16, 16),
            (24, 24),
            (32, 32),
            (48, 48),
            (64, 64),
            (128, 128),
            (256, 256),
        ],
        append_images=[img16, img24, img32, img48, img64, img128],
    )
    written.append(ico_path)

    favicon_path = out_dir / "favicon-32.png"
    img32.save(favicon_path, format="PNG")
    written.append(favicon_path)

    icon192_path = out_dir / "icon-192.png"
    resize_from(master_normal, 192).save(icon192_path, format="PNG")
    written.append(icon192_path)

    icon512_path = out_dir / "icon-512.png"
    resize_from(master_normal, 512).save(icon512_path, format="PNG")
    written.append(icon512_path)

    icon1024_path = out_dir / "icon-1024.png"
    master_normal.save(icon1024_path, format="PNG")
    written.append(icon1024_path)

    for path in written:
        print(str(path.resolve()))

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
