import assert from "node:assert/strict";
import test from "node:test";
import Ajv from "ajv";
import postcss from "postcss";
import sourceMap from "source-map-js";
import * as prettier from "prettier";
import sortImports from "@trivago/prettier-plugin-sort-imports";

test("AJV resolves an ordinary relative JSON Schema reference without networking", () => {
  const ajv = new Ajv();
  ajv.addSchema({
    $id: "https://schema.example.invalid/fixtures/shared.json",
    $defs: {name: {type: "string", minLength: 1}},
  });
  const validate = ajv.compile({
    $id: "https://schema.example.invalid/fixtures/root.json",
    $ref: "./shared.json#/$defs/name",
  });
  assert.equal(validate("Nodarc"), true);
  assert.equal(validate(42), false);
  assert.equal(validate(""), false);
});

test("PostCSS generates a source map that resolves the original source", async () => {
  const result = await postcss().process(".fixture { color: blue; }", {
    from: "fixture.css", to: "fixture.out.css", map: { inline: false, annotation: false },
  });
  assert.match(result.css, /color: blue/);
  assert.ok(result.map);
  const consumer = new sourceMap.SourceMapConsumer(result.map.toJSON());
  const original = consumer.originalPositionFor({line: 1, column: 0});
  assert.ok(original.source.endsWith("fixture.css"));
  assert.equal(original.line, 1);
});

test("the existing Prettier import-sort plugin still sorts imports and specifiers", async () => {
  const source = 'import {z, a} from "zeta";\nimport {b} from "alpha";\nimport local from "./local";\n';
  const formatted = await prettier.format(source, {
    parser: "typescript",
    plugins: [sortImports],
    importOrder: ["^[./]"],
    importOrderSeparation: true,
    importOrderSortSpecifiers: true,
  });
  assert.equal(formatted, 'import { b } from "alpha";\nimport { a, z } from "zeta";\n\nimport local from "./local";\n');
});
