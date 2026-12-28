// Run against a production build with its measurement manifest:
// npm run build -- --manifest && node scripts/board-lazy-css-check.mjs
// Workbox still precaches static assets; this checks foreground lazy loading,
// not a smaller offline install or any changed cache policy.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const dist = new URL("../dist/", import.meta.url);
const read = (file) => readFileSync(new URL(file, dist));
const manifest = JSON.parse(read(".vite/manifest.json"));
const styles = (entries) => {
  const visited = new Set(), css = new Set();
  function visit(entry) {
    if (visited.has(entry)) return;
    visited.add(entry);
    const chunk = manifest[entry];
    assert.ok(chunk, "missing built chunk: " + entry);
    for (const file of chunk.css ?? []) css.add(file);
    for (const dependency of chunk.imports ?? []) visit(dependency);
  }
  for (const entry of entries) visit(entry);
  return css;
};

const eager = styles(["index.html", "src/mount.tsx", "src/authenticatedApp.ts"]);
const drawingEntry = manifest["src/drawingLibrary.ts"];
assert.ok(drawingEntry?.isDynamicEntry, "drawing library must remain a lazy chunk");
assert.ok(
  manifest["src/authenticatedApp.ts"].dynamicImports?.includes("src/drawingLibrary.ts"),
  "the authenticated app must load drawing assets via the lazy boundary",
);
const drawingStyles = styles(["src/drawingLibrary.ts"]);
const drawingCss = [...drawingStyles].filter((file) => read(file).includes(".excalidraw"));
assert.ok(drawingCss.length > 0, "drawing chunk must include its actual stylesheet");
for (const file of eager) {
  assert.ok(!read(file).includes(".excalidraw"), "drawing styles eagerly loaded: " + file);
}
const precache = read("sw.js").toString("utf8");
for (const file of drawingCss) {
  assert.ok(!eager.has(file), "drawing stylesheet must not be an eager dependency");
  assert.ok(precache.includes(JSON.stringify(file)), "drawing stylesheet must still be precached");
}
const measure = (files) => [...files].reduce((total, file) => {
  const body = read(file);
  return { bytes: total.bytes + body.length, gzip: total.gzip + gzipSync(body).length };
}, { bytes: 0, gzip: 0 });
console.log("PASS lazy built drawing styles", {
  eagerCss: measure(eager),
  deferredDrawingCss: measure(drawingCss),
  drawingCss,
});
