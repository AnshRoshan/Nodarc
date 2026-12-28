#!/usr/bin/env python3
"""Render the README-only hero from Cortex's existing Cycles still and icon.

Requires Pillow plus installed open-source Inter/Space Grotesk/DM Mono fonts.
No external images, model changes, or network requests.
"""
from pathlib import Path
import argparse
from PIL import Image, ImageDraw, ImageFont, ImageOps

ROOT = Path(__file__).resolve().parents[2]

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--fonts", type=Path,
    default=Path("/usr/share/fonts/truetype/artifacts"),
    help="directory containing the inter, dm-mono, and space-grotesk font folders")
args = parser.parse_args()

W, H = 1400, 640
canvas = Image.new("RGB", (W, H), "#000000")
draw = ImageDraw.Draw(canvas)

def font(family, filename, size):
    return ImageFont.truetype(str(args.fonts / family / filename), size)

headline = font("space-grotesk", "SpaceGrotesk_700Bold.ttf", 63)
brand = font("space-grotesk", "SpaceGrotesk_700Bold.ttf", 37)
body = font("inter", "Inter_400Regular.ttf", 26)
mono = font("dm-mono", "DMMono_400Regular.ttf", 15)
tag = font("inter", "Inter_700Bold.ttf", 17)

# The original native 3D design is the hero, not a generic stock visual.
still = Image.open(ROOT / "public/cortex-hero/fallback-dark.webp").convert("RGB")
still.thumbnail((876, 608), Image.Resampling.LANCZOS)
canvas.paste(still, (524, 12))
icon = Image.open(ROOT / "public/pwa-512.png").convert("RGB")
icon = ImageOps.fit(icon, (53, 53), method=Image.Resampling.LANCZOS)
mask = Image.new("L", icon.size)
ImageDraw.Draw(mask).rounded_rectangle((0, 0, 52, 52), radius=14, fill=255)
canvas.paste(icon, (59, 66), mask)
draw.text((127, 68), "Cortex", font=brand, fill="#f6f7fb")
draw.line((59, 150, 462, 150), fill="#292532", width=1)
draw.text((59, 173), "SELF-HOSTED COLLABORATION", font=mono, fill="#c7b3ff")

draw.text((56, 216), "Work together.", font=headline, fill="#f8f9ff")
# Restrained chromatic typography echoes the native peer cursors.
phrase = "Stay in control."
bounds = draw.textbbox((0, 0), phrase, font=headline)
text_w = bounds[2] - bounds[0]
assert text_w < 510
text_mask = Image.new("L", (text_w + 4, 82))
ImageDraw.Draw(text_mask).text((0, 0), phrase, font=headline, fill=255)
gradient = Image.new("RGB", text_mask.size)
stops = [(190, 168, 253), (121, 197, 249), (115, 222, 218)]
for x in range(gradient.width):
    t = x / max(gradient.width - 1, 1) * 2
    i = min(int(t), 1)
    f = t - i
    color = tuple(round(a + (b-a)*f) for a,b in zip(stops[i], stops[i+1]))
    ImageDraw.Draw(gradient).line((x, 0, x, gradient.height), fill=color)
canvas.paste(gradient, (56, 290), text_mask)

draw.text((61, 392), "A private space for your team's", font=body, fill="#d3d4df")
draw.text((61, 429), "conversation, documents and ideas.", font=body, fill="#d3d4df")

# Peer colours denote the collaborative surface, matching the illustration.
x = 61
for label, color in [("LIVE EDITING", "#b1a3fc"), ("CHAT", "#74d7db"), ("FILES", "#fda37e")]:
    draw.rounded_rectangle((x, 520, x+11, 531), radius=5, fill=color)
    draw.text((x+19, 515), label, font=tag, fill="#e5e7ef")
    x += 19 + int(draw.textlength(label, font=tag)) + 25

draw.line((60, 577, 493, 577), fill="#292532", width=1)
draw.text((61, 594), "FIG. 01  /  THE SHARED SURFACE", font=mono, fill="#aaa7b3")
out = ROOT / "docs/brand/cortex-readme.webp"
canvas.save(out, "WEBP", quality=94, method=6, exact=True)
print(f"{out.name}: {W}×{H}, {out.stat().st_size:,} bytes")

