// Standalone: NODE_PATH=<esbuild, React deps, playwright> [CORTEX_TEST_CHROMIUM=/path/to/chrome]
// node scripts/workspace-file-refresh-browser.mjs
// Mounts WorkspaceApp, FileTree, EditorPane, and its actual large-file preview.
// Only unused editor engines are stubbed. All HTTP data and poll ticks are synthetic.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = require("esbuild"), { chromium } = require("playwright");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const result = await build({
  absWorkingDir: root, entryPoints: ["tests/fixtures/workspace-file-refresh.jsx"],
  bundle: true, write: false, jsx: "automatic", target: "es2022",
  nodePaths: [dirname(dirname(require.resolve("react/package.json")))],
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{ name: "unused-editor-engines", setup(b) {
    b.onResolve({ filter: /^(@monaco-editor\/react|monaco-editor\/esm\/vs\/editor\/editor.api|\.\/(editorThemes|rustpad|HtmlPreview|BinaryView|Whiteboard|MarkdownPreview))$/ },
      args => ({ path: args.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({
      contents: path === "./editorThemes" ? 'export const EDITOR_THEMES=[], SWATCHES={}, useEditorThemeId=()=>["default"], registerThemes=()=>{}, resolveMonacoTheme=()=>"vs"'
        : path.includes("editor.api") ? "export const KeyMod={}, KeyCode={}, editor={}"
        : "export default function UnusedEngine(){return null}",
    }));
  } }],
});
const browser = await chromium.launch({ headless: true,
  ...(process.env.CORTEX_TEST_CHROMIUM ? { executablePath: process.env.CORTEX_TEST_CHROMIUM } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, serviceWorkers: "block" });
  const origin = "https://workspace.example.invalid/";
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => route.request().isNavigationRequest() && route.request().url() === origin
    ? route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' }) : route.abort());
  await page.routeWebSocket("**/*", ws => ws.close());
  await page.goto(origin);
  await page.addScriptTag({ content: result.outputFiles[0].text });
  page.setDefaultTimeout(6000);
  const pending = async (i, workspace = 1) => {
    await page.waitForFunction(i => window.fixture.pending.length === i + 1, i);
    assert.deepEqual(await page.evaluate(i => {
      const r = window.fixture.pending[i]; return [r.ws, r.cache];
    }, i), [workspace, "no-store"]);
  };
  const settle = (i, status, path) => page.evaluate(args => window.fixture.settle(...args), [i, status, path]);
  const poll = () => page.evaluate(() => window.fixture.poll());
  const visit = slug => page.evaluate(slug => window.fixture.visit(slug), slug);
  const frame = () => page.evaluate(() => new Promise(requestAnimationFrame));
  const retry = page.getByRole("button", { name: "Retry file list" });
  const empty = page.getByText("No files yet.", { exact: false });
  const initialProblem = page.getByText("Couldn’t load workspace files.", { exact: true });
  const stale = page.getByText("Couldn’t refresh files. Showing the last file list.", { exact: true });
  const denied = page.getByText("Workspace files are no longer available.", { exact: true });
  const row = name => page.getByRole("navigation", { name: "Files" }).getByText(name, { exact: true });
  const preview = page.getByRole("textbox", { name: /^Read-only preview of / });

  await pending(0); await settle(0, 503); await initialProblem.waitFor();
  assert.equal(await empty.count(), 0);
  await retry.press("Enter"); await pending(1); await settle(1, 200, "notes.txt");
  await row("notes.txt").click(); await preview.waitFor();
  assert.equal(await preview.inputValue(), "Synthetic preview, not a real file.");
  await preview.focus();
  await preview.evaluate(el => { window.openPreview = el; el.setSelectionRange(3, 7); });
  for (const [i, status] of [[2, 503], [3, 0]]) {
    await poll(); await pending(i); await settle(i, status); await stale.waitFor();
    assert.deepEqual(await preview.evaluate(el => [el === window.openPreview, document.activeElement === el,
      el.selectionStart, el.selectionEnd, window.fixture.rawReads]), [true, true, 3, 7, 1]);
  }
  await retry.press("Space"); await pending(4); await settle(4, 200, "notes.txt");
  await stale.waitFor({ state: "detached" });
  assert.ok(await preview.evaluate(el => el === window.openPreview));

  // An overlapping read launched before denial cannot restore the file names or tab.
  await poll(); await pending(5); await poll(); await pending(6);
  await settle(5, 403); await denied.waitFor();
  assert.equal(await preview.count(), 0); assert.equal(await row("notes.txt").count(), 0);
  await settle(6, 200, "obsolete.txt"); await frame();
  assert.equal(await row("obsolete.txt").count(), 0); await denied.waitFor();
  await retry.press("Enter"); await pending(7); await settle(7, 503);
  await initialProblem.waitFor(); assert.equal(await preview.count(), 0);
  await retry.press("Enter"); await pending(8); await settle(8, 200, "notes.txt"); await row("notes.txt").waitFor();
  assert.equal(await preview.count(), 0, "an earlier tab must not reopen automatically");
  for (const [i, status] of [[9, 401], [11, 404]]) {
    await row("notes.txt").click(); await preview.waitFor();
    await poll(); await pending(i); await settle(i, status); await denied.waitFor();
    assert.equal(await preview.count(), 0); assert.equal(await row("notes.txt").count(), 0);
    await retry.press("Enter"); await pending(i+1); await settle(i+1, 200, "notes.txt");
    await row("notes.txt").waitFor(); assert.equal(await preview.count(), 0);
  }

  // Old A success and B denial must not publish into the newer visit to A.
  await poll(); await pending(13); await visit("bravo"); await pending(14, 2);
  await visit("alpha"); await pending(15); await settle(15, 503); await initialProblem.waitFor();
  await settle(13, 200, "former.txt"); await settle(14, 403); await frame();
  await initialProblem.waitFor(); assert.equal(await row("former.txt").count(), 0);
  await retry.press("Enter"); await pending(16); await settle(16, 200, ""); await empty.waitFor();
  await poll(); await pending(17);
  await page.evaluate(() => window.fixture.pending[17].resolve(new Response('{"workspace":{"id":1},"files":[{"workspace_id":1}]}')));
  await initialProblem.waitFor(); assert.equal(await empty.count(), 0);
  assert.ok(!await page.getByText("private error detail", { exact: false }).count());
  assert.deepEqual(errors, []);
  console.log("PASS: mounted Explorer initial failure, poll/network outage keeps editor node/focus/selection, keyboard retry, 401/403/404 purge, pre-denial in-flight and A→B→A fences, verified empty list, malformed response.");
} finally { await browser.close(); }
