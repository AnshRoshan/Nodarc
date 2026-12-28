import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const source = path => readFile(new URL(`../src/${path}`, import.meta.url), "utf8");

test("public bootstrap keeps editor setup behind the authenticated application module", async () => {
  const [mount, gate, app] = await Promise.all([source("mount.tsx"), source("AuthGate.tsx"), source("authenticatedApp.ts")]);
  assert.doesNotMatch(mount, /monaco-editor|rustpad-wasm|loader\.config/);
  assert.doesNotMatch(gate, /^import .* from "\.\/App";$/m);
  assert.match(gate, /void import\("\.\/authenticatedApp"\)/);
  assert.match(gate, /if \(state === "out"\)[\s\S]+return <AuthenticatedWorkspace \/>/);
  assert.match(app, /loader\.config\(\{ monaco \}\)/);
  assert.match(app, /import "rustpad-wasm"/);
  assert.match(app, /export \{ default \} from "\.\/App"/);
});
