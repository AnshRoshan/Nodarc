import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
const src = new URL("../src/", import.meta.url);
const source = path => readFile(new URL(path, src), "utf8");

// Value imports/re-exports, including multiline and side-effect imports. A
// TypeScript type-only import and the lazy import() expression are not eager.
const staticImports = text => [...text.matchAll(
  /^(?:import|export)\s+(?!type\b)(?:[^;]*?\bfrom\s+)?["']([^"']+)["']\s*;/gm,
)].map(match => match[1]);

test("public bootstrap keeps editor setup behind the authenticated application module", async () => {
  const [mount, gate, app, pane, configured, solo] = await Promise.all([
    source("mount.tsx"), source("AuthGate.tsx"), source("authenticatedApp.ts"),
    source("EditorPane.tsx"), source("configuredMonacoEditor.ts"), source("SoloEditor.tsx"),
  ]);
  assert.doesNotMatch(mount, /monaco-editor|rustpad-wasm|loader\.config|configuredMonacoEditor/);
  assert.doesNotMatch(gate, /^import .* from "\.\/App";$/m);
  assert.match(gate, /void import\("\.\/authenticatedApp"\)/);
  assert.match(gate, /if \(state === "out"\)[\s\S]+return <AuthenticatedWorkspace \/>/);
  assert.match(app, /import "rustpad-wasm"/);
  assert.match(app, /export \{ default \} from "\.\/App"/);
  assert.doesNotMatch(app, /monaco-editor|loader\.config|MonacoEnvironment|configuredMonacoEditor/);

  // The authenticating app has no eager editor import, and opening a live
  // text document is the only first-mount path into the shared module.
  assert.match(pane, /return editorModule \?\?= import\("\.\/configuredMonacoEditor"\)/);
  assert.match(pane, /const needsEditor = Boolean\(docId\) && !settingsHere/);
  assert.match(pane, /if \(!needsEditor \|\| LocalEditor\) return/);
  assert.match(pane, /LocalEditor && \(needsEditor \|\| monaco\)/);
  assert.ok(staticImports(solo).includes("./configuredMonacoEditor"));
  for (const path of (await readdir(src, { recursive: true })).filter(p => /\.[jt]sx?$/.test(p))) {
    const imports = staticImports(await source(path));
    // SoloEditor is retained legacy code but has no static caller. Its
    // local configured import is safe only while it remains out of the shell.
    assert.ok(!imports.some(name => /(?:^|\/)SoloEditor(?:\.[jt]sx?)?$/.test(name)),
      path + " eagerly imports the legacy editor");
    if (path === "configuredMonacoEditor.ts" || path === "SoloEditor.tsx") continue;
    assert.ok(!imports.some(name => /^(?:@monaco-editor\/react|monaco-editor)(?:\/|$)/.test(name) ||
      /(?:^|\/)configuredMonacoEditor(?:\.[jt]sx?)?$/.test(name)),
      path + " eagerly imports the Monaco runtime");
  }

  // Local worker factories and the configured loader still run before the
  // lazy module exposes the component, rather than using a CDN fallback.
  assert.match(configured, /import Editor, \{ loader \} from "@monaco-editor\/react";/);
  assert.match(configured, /import \* as monaco from "monaco-editor";/);
  assert.match(configured, /self\.MonacoEnvironment = \{[\s\S]+loader\.config\(\{ monaco \}\);[\s\S]+export default Editor;/);
  for (const [factory, module] of [
    ["editorWorker", "monaco-editor/esm/vs/editor/editor.worker?worker"],
    ["cssWorker", "monaco-editor/esm/vs/language/css/css.worker?worker"],
    ["htmlWorker", "monaco-editor/esm/vs/language/html/html.worker?worker"],
    ["jsonWorker", "monaco-editor/esm/vs/language/json/json.worker?worker"],
    ["tsWorker", "monaco-editor/esm/vs/language/typescript/ts.worker?worker"],
  ]) {
    assert.ok(configured.includes(`import ${factory} from "${module}";`));
    assert.ok(configured.includes(`return new ${factory}();`));
  }
});
