# Shared Surface: original Cortex landing illustration

The public, signed-out `Landing.tsx` component presents an original model built in Blender: three separate fictional peers, one editable file surface and two indexed leaves. This is not a live session, remote rendering or a screenshot of someone's data. It has no effect on authentication, workspace state or provider calls.

`public/cortex-hero/scene.glb.gz` contains the compressed native glTF scene. `scene.js` is the locally bundled browser renderer, using three.js (MIT notice adjacent). The 2D posters use the same scene: the dark edition has true black edges, and the light edition fades to transparent. The Blender geometry includes the peer rigs and font glyphs (DejaVu notice adjacent). No third-party models, HDRIs or textures were used. The app can function without WebGL; users with reduced motion initially get just the still, and animation pauses offscreen/in hidden tabs. A local accessible play/pause control is available.

## Rebuild browser bundle

From this directory with Node and npm:

```sh
npm ci
npm run build
node --test check.mjs
```

The additional dependencies are isolated to this build directory: they are not runtime application dependencies. The checked-in optimized scene bundle runs from its own same-origin public path, only when requested by the landing component. The app's authenticated editor doesn't import the renderer. The companion PWA palette change excludes the optional hero assets from precaching.

## Recreate the original asset

In this directory, use Blender 4.3.x and DejaVu Sans Mono regular/bold (script uses the installed Linux font paths). The native source has no external meshes, image textures or HDRIs. The raw GLB is an intermediate, not an additional shipped asset.

```sh
blender -b -t 2 -P create-model.py -- "$PWD" source
blender -b -t 2 Cortex-Shared-Surface.blend -P export-model.py -- "$PWD/scene.glb"
gzip -n -9 -c scene.glb > ../../public/cortex-hero/scene.glb.gz
```

For the matching stills, run the scene generator with `final` to produce the 1320×916 studio render, render the silhouette, and then run the two Python export scripts (Pillow, NumPy and SciPy). Copy the corresponding WebP files to the public asset folder.

```sh
blender -b -t 2 -P create-model.py -- "$PWD" final
blender -b -t 2 Cortex-Shared-Surface.blend -P render-matte.py -- "$PWD"
python black-export.py
python light-export.py
cp Cortex-Shared-Surface-Black.webp ../../public/cortex-hero/fallback-dark.webp
cp fallback-light.webp ../../public/cortex-hero/fallback-light.webp
```

Live WebGL lighting is intentionally optimized for browsers rather than ray-traced Cycles. Actual full native geometry, animated camera perspective and peer rigs are retained.
