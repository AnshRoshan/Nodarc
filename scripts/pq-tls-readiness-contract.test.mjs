import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = path => readFile(new URL(path, import.meta.url), "utf8");

test("hybrid TLS readiness fixture uses the backend's exact successful body", async () => {
  // The backend integration test also asserts the real route body. This
  // cross-language guard runs in ordinary CI, even without a Go compiler.
  const [backend, backendTest, probe, fixture] = await Promise.all([
    read("../rustpad-server/src/readiness.rs"),
    read("../rustpad-server/tests/readiness.rs"),
    read("pq-tls-probe/main.go"),
    read("pq-tls-probe/main_test.go"),
  ]);
  const literal = (source, pattern) => {
    const match = source.match(pattern);
    assert.ok(match, "No exact readiness literal found");
    return Buffer.from(JSON.parse(match[1]));
  };
  const expected = Buffer.from("ready\n");
  assert.equal(expected.length, 6);
  assert.deepEqual(literal(backend, /\(StatusCode::OK,\s*("[^"]*")\)/), expected);
  assert.deepEqual(literal(backendTest, /assert_eq!\(healthy\.body\(\),\s*("[^"]*")\)/), expected);
  assert.deepEqual(literal(probe, /resp\.StatusCode != http\.StatusOK \|\| string\(body\) != ("[^"]*")/), expected);
  assert.deepEqual(literal(fixture, /return responseServer\(t, curves, minVersion, http\.StatusOK,\s*("[^"]*")\)/), expected);
});
