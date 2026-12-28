import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// Both consumers resolve different brace-expansion major versions. Keep the
// actual nested resolution and ordinary matching behavior intact.
test("modern and legacy tooling glob consumers preserve brace expansion", () => {
  const modern = require("minimatch").minimatch;
  const legacy = createRequire(require.resolve("filelist/package.json"))("minimatch");
  const pattern = "docs/{plans,notes}/*.{md,txt}";
  for (const match of [modern, legacy]) {
    assert.equal(match("docs/plans/launch.md", pattern), true);
    assert.equal(match("docs/notes/meeting.txt", pattern), true);
    assert.equal(match("docs/archive/launch.md", pattern), false);
    assert.equal(match("docs/plans/launch.csv", pattern), false);
  }
});

test("Babel and Sharp resolve their own compatible semver versions", () => {
  const babelSemver = createRequire(require.resolve("@babel/core/package.json"))("semver");
  const sharpSemver = createRequire(require.resolve("sharp"))("semver");
  for (const semver of [babelSemver, sharpSemver]) {
    assert.equal(semver.satisfies("1.2.3", "^1.2.0"), true);
    assert.equal(semver.satisfies("2.0.0", "^1.2.0"), false);
    assert.equal(semver.satisfies("1.3.0-beta.1", "^1.2.0"), false);
    assert.equal(semver.maxSatisfying(["1.2.1", "1.3.0", "2.0.0"], "^1.2.0"), "1.3.0");
  }
});
