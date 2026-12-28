import assert from "node:assert/strict";
import test from "node:test";
import { fixtureFileLink } from "./release-private-links-fixture.mjs";

test("fixture links are stable local fragments with no remote target or path injection", () => {
  const origin = "http://127.0.0.1:43210";
  const doc = "1234567890abcdef".repeat(2);
  assert.equal(fixtureFileLink(origin, doc), origin + "/#cortex-file=" + doc);
  for (const target of [
    "https://example.invalid", "http://localhost:43210", "http://127.0.0.1:43210/",
    origin + "/api", origin + "?query", origin + "#fragment", "http://127.0.0.1:1@other.invalid",
  ]) {
    assert.throws(() => fixtureFileLink(target, doc));
  }
  for (const id of ["", "../other", doc.toUpperCase(), doc + "x", doc.slice(1), doc + "?redirect=x"]) {
    assert.throws(() => fixtureFileLink(origin, id));
  }
});
