import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { canvasColor, darkInk, darkSurface } from "../src/canvasPalette.ts";

function luminance(hex) {
  const rgb = hex.slice(1).match(/../g).map((byte) => {
    const s = Number.parseInt(byte, 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
}

test("all dark text levels meet 4.5:1 on the interactive surface ramp", () => {
  for (const [ink, foreground] of Object.entries(darkInk)) {
    for (const [surface, background] of Object.entries(darkSurface)) {
      const ratio = (luminance(foreground) + 0.05) / (luminance(background) + 0.05);
      assert.ok(ratio >= 4.5, `${ink} on ${surface}: ${ratio.toFixed(2)}:1`);
    }
  }
});

test("first-paint browser chrome has a single fallback matching the default canvas", () => {
  const entry = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const matches = [...entry.matchAll(/<meta name="theme-color" content="([^"]+)"[^>]*>/g)];
  assert.deepEqual(matches.map((m) => m[1]), [canvasColor.dark]);
  assert.equal(darkSurface.bg, "#000000");
});
