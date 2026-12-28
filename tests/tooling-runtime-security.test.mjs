import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { jsx } from "@emotion/react";
import { renderToStaticMarkup } from "react-dom/server";
import { cosmiconfig } from "cosmiconfig";
import { rollup } from "rollup";
import terserPlugin from "@rollup/plugin-terser";

const require = createRequire(import.meta.url);

test("Emotion still renders scoped styles and escaped child text", () => {
  const html = renderToStaticMarkup(
    jsx("div", { css: { color: "rgb(1, 2, 3)" } }, "Nodarc <workspace>"),
  );
  assert.match(html, /data-emotion="css /);
  assert.match(html, /color:rgb\(1, 2, 3\)/);
  assert.match(html, /<div class="css-[a-z0-9]+">Nodarc &lt;workspace&gt;<\/div>/);
});

test("cosmiconfig loads YAML from its own nested parser", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nodarc-config-"));
  const file = join(dir, "fixture.yaml");
  try {
    await writeFile(file, "workspace:\n  name: Nodarc\n  roles: [owner, member]\n");
    const result = await cosmiconfig("fixture").load(file);
    assert.deepEqual(result.config, {workspace: {name: "Nodarc", roles: ["owner", "member"]}});
    assert.equal(result.filepath, file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the PWA tooling's Rollup minifier still serializes options and emits executable code", async () => {
  const bundle = await rollup({
    input: "virtual-nodarc-entry",
    plugins: [{
      name: "test-fixture",
      resolveId(id) { return id === "virtual-nodarc-entry" ? id : null; },
      load(id) {
        return id === "virtual-nodarc-entry"
          ? "export function label(name) { const prefix = 'Workspace: '; return prefix + name; }"
          : null;
      },
    }, terserPlugin({maxWorkers: 1})],
  });
  try {
    const {output} = await bundle.generate({format: "es"});
    assert.equal(output.length, 1);
    assert.equal(output[0].type, "chunk");
    const generated = await import("data:text/javascript;base64," + Buffer.from(output[0].code).toString("base64"));
    assert.equal(generated.label("Nodarc"), "Workspace: Nodarc");
  } finally {
    await bundle.close();
  }
});

test("the same Terser dependency honors the caller's source content opt-out", async () => {
  const { minify } = createRequire(require.resolve("@rollup/plugin-terser"))("terser");
  const original = { version: 3, names: [], sources: ["fixture.js"], mappings: "AAAA", sourcesContent: ["// synthetic original source"] };
  const options = { sourceMap: { content: original, includeSources: false, asObject: true } };
  const result = await minify({"compiled.js": "function fixture(){return 42}"}, options);
  assert.ok(result.code);
  assert.ok(result.map);
  assert.ok(result.map.sources.includes("fixture.js"));
  assert.ok(!result.map.sourcesContent, "input source content must not be copied when explicitly disabled");
});
