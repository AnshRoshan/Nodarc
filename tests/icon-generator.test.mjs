import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import sharp from "sharp";

const root = fileURLToPath(new URL("../", import.meta.url));
const icons = {
  "pwa-192.png": 192,
  "pwa-512.png": 512,
  "pwa-maskable-512.png": 512,
  "apple-touch-icon.png": 180,
};

test("the actual icon generator renders all canonical sizes with the patched native library", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "nodarc-icon-fixture-"));
  try {
    const publicDir = join(fixture, "public"), scriptsDir = join(fixture, "scripts");
    mkdirSync(publicDir);
    mkdirSync(scriptsDir);
    copyFileSync(join(root, "public", "favicon.svg"), join(publicDir, "favicon.svg"));
    const script = join(scriptsDir, "make-icons.cjs");
    copyFileSync(join(root, "scripts", "make-icons.cjs"), script);

    // Invoke the production entry point on a disposable copy, never rewriting
    // checked-in icon assets. Resolve Sharp from this checkout's locked modules.
    const result = spawnSync(process.execPath, [script], {
      cwd: fixture, encoding: "utf8", timeout: 30000,
      env: {...process.env, NODE_PATH: [join(root, "node_modules"), process.env.NODE_PATH].filter(Boolean).join(delimiter)},
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);

    for (const [name, size] of Object.entries(icons)) {
      const output = join(publicDir, name);
      const rendered = sharp(output);
      const metadata = await rendered.metadata();
      assert.equal(metadata.format, "png", name);
      assert.deepEqual([metadata.width, metadata.height, metadata.channels], [size, size, 4], name);
      const pixel = await sharp(output).extract({left: 0, top: 0, width: 1, height: 1}).raw().toBuffer();
      assert.deepEqual([...pixel], [0x52, 0x46, 0xb6, 255], name);
      assert.notEqual(readFileSync(output).length, 0, name);
      // A solid surround alone is not a valid icon: the canonical white mark
      // must remain visible, without pinning renderer-dependent edge pixels.
      const rgba = await sharp(output).raw().toBuffer();
      let white = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i] >= 245 && rgba[i + 1] >= 245 && rgba[i + 2] >= 245 && rgba[i + 3] === 255) white++;
      }
      assert.ok(white > size * size * 0.02, name);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
