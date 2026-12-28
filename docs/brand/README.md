# Cortex README art

The repository banner is a README-specific composition, not a screenshot
of an account or an animated site. It uses the same native-model Cycles still
(`public/cortex-hero/fallback-dark.webp`) and the existing Cortex application
icon. The clipped mark, typography, true-black canvas and accent colors
are repository-only; the live landing and its reduced-motion poster are
unchanged.

Run `python docs/brand/render-readme-hero.py --fonts /path/to/font-family-folders`
from this repository. Pillow and the open-source Space Grotesk, Inter and
DM Mono TrueType fonts are needed only for this regeneration; no fonts or
new rendering dependency ship in the app. See
[Shared Surface's Blender source and renderer](../../scripts/cortex-hero/README.md)
for the model, its source and the corresponding asset notices.
