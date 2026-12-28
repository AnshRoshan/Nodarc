// Manual mounted regression. Use an isolated esbuild/Playwright toolchain:
// NODE_PATH=<test modules> node scripts/large-text-preview-browser.mjs.
// Optionally set CORTEX_TEST_CHROMIUM to a local Chromium executable.
// All file reads/downloads are synthetic. No credentials or external network.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const { chromium } = require("playwright");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packages = dirname(dirname(require.resolve("react/package.json")));
const result = await build({
  absWorkingDir: root, bundle: true, write: false, jsx: "automatic", target: "es2022",
  nodePaths: [packages], define: { "process.env.NODE_ENV": '"production"' },
  stdin: {
    resolveDir: root, loader: "jsx", contents: `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { ChakraProvider } from "@chakra-ui/react";
import EditorPane from "./src/EditorPane";
const files = ["large-a.md", "large-b.html"].map((path, i) => ({
  id: i + 1, path, workspace_id: 1, doc_id: "fixture" + i, kind: "text", size: 700000
}));
const fixture = window.fixture = { reads: [], downloads: [], sockets: 0 };
window.fetch = (url, init) => new Promise((resolve) => {
  fixture.reads.push({ url, init, resolve });
});
// Do not write a real download to disk. Record the browser anchor activation.
HTMLAnchorElement.prototype.click = function () { fixture.downloads.push(this.download); };
function App() {
  const [id, setId] = useState(1);
  const [canDownload, setCanDownload] = useState(true);
  fixture.allow = setCanDownload;
  return <ChakraProvider><EditorPane
    groups={[{ files, activeFileId: id }]} workspaceFiles={files}
    focused={0} canManage={canDownload} userLabel="Fixture" recents={[]}
    settingsActive={false} onSelectTab={(_, id) => setId(id)}
    onFocusGroup={() => {}} /></ChakraProvider>;
}
createRoot(document.getElementById("root")).render(<App />);
`},
  plugins: [{ name: "inert-unrelated-editors", setup(b) {
    b.onResolve({ filter: /^(@monaco-editor\/react|monaco-editor\/esm\/vs\/editor\/editor.api|\.\/(editorThemes|rustpad|HtmlPreview|BinaryView|Whiteboard|MarkdownPreview))$/ },
      args => ({ path: args.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents:
      args.path === "./editorThemes" ? 'export const useEditorThemeId=()=>["default"];export const registerThemes=()=>{};export const resolveMonacoTheme=()=>"vs"'
      : args.path.includes("editor.api") ? "export const KeyMod={},KeyCode={},editor={}"
      : args.path === "./rustpad" ? "export default class Rustpad {constructor(){window.fixture.sockets++}}"
      : "export default function InertEditor(){return null}"
    }));
  }}],
});
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CORTEX_TEST_CHROMIUM ? { executablePath: process.env.CORTEX_TEST_CHROMIUM } : {}),
});
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, serviceWorkers: "block" });
  page.setDefaultTimeout(6000);
  const origin = "https://preview.example.invalid/";
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => route.request().isNavigationRequest() && route.request().url() === origin
    ? route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' }) : route.abort());
  await page.routeWebSocket("**/*", ws => ws.close());
  await page.goto(origin);
  await page.addScriptTag({ content: result.outputFiles[0].text });
  let next = 0;
  const request = async url => {
    const index = next++;
    await page.waitForFunction(index => window.fixture.reads.length > index, index);
    assert.equal(await page.evaluate(i => window.fixture.reads[i].url, index), url);
    return index;
  };
  const settle = (index, status, body = "file text") => page.evaluate(
    ({ index, status, body }) => window.fixture.reads[index].resolve(new Response(body, {
      status, headers: { "content-type": "text/plain" }
    })), { index, status, body });
  const aborted = index => page.evaluate(i => window.fixture.reads[i].init.signal.aborted, index);
  const flush = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const area = page.getByRole("textbox");
  const download = page.getByRole("button", { name: "Download full file" });
  const retry = page.getByRole("button", { name: "Retry preview" });
  const denied = page.getByText("This file is unavailable or you no longer have access.", { exact: true });
  const tab = path => page.getByText(path, { exact: true });

  await settle(await request("/api/files/1/raw"), 200, "private fixture A");
  await area.waitFor();
  assert.equal(await area.inputValue(), "private fixture A");
  // A temporary server failure must preserve the last admitted read.
  await download.click();
  await settle(await request("/api/files/1/download"), 503);
  await page.getByText("Download failed", { exact: true }).waitFor();
  assert.equal(await area.inputValue(), "private fixture A");

  // An explicit protected-download denial must clear the same open preview
  // immediately, not wait for the unrelated explorer membership poll.
  for (const status of [401, 403, 404]) {
    await download.click();
    await settle(await request("/api/files/1/download"), status, "unavailable fixture");
    await denied.waitFor();
    assert.equal(await area.count(), 0);
    assert.equal(await download.count(), 0);
    await retry.click();
    assert.equal(await area.count(), 0);
    await settle(await request("/api/files/1/raw"), 200, "fresh " + status);
    await area.waitFor();
    assert.equal(await area.inputValue(), "fresh " + status);
  }

  // A departed successful download cannot save bytes, even if its request
  // resolves late despite being aborted. No visible stale denial either.
  await download.click();
  const oldSuccess = await request("/api/files/1/download");
  await tab("large-b.html").click();
  await settle(await request("/api/files/2/raw"), 200, "current B");
  await area.waitFor();
  assert.equal(await aborted(oldSuccess), true);
  await settle(oldSuccess, 200, "formerly admitted A");
  await flush();
  assert.deepEqual(await page.evaluate(() => window.fixture.downloads), []);
  assert.equal(await area.inputValue(), "current B");
  await download.click();
  const oldDenial = await request("/api/files/2/download");
  await tab("large-a.md").click();
  await settle(await request("/api/files/1/raw"), 200, "current A");
  await area.waitFor();
  assert.equal(await aborted(oldDenial), true);
  await settle(oldDenial, 403);
  await flush();
  assert.equal(await area.inputValue(), "current A");
  assert.equal(await denied.count(), 0);

  // Permission changing while the same tab remains open also cancels a
  // pending download; no future completion can use the old grant.
  await download.click();
  const oldGrant = await request("/api/files/1/download");
  await page.evaluate(() => window.fixture.allow(false));
  await download.waitFor({ state: "detached" });
  assert.equal(await aborted(oldGrant), true);
  await settle(oldGrant, 200);
  await flush();
  assert.deepEqual(await page.evaluate(() => window.fixture.downloads), []);

  await page.evaluate(() => window.fixture.allow(true));
  await download.click();
  await settle(await request("/api/files/1/download"), 200);
  await page.waitForFunction(() => window.fixture.downloads.length === 1);
  assert.deepEqual(await page.evaluate(() => window.fixture.downloads), ["large-a.md"]);
  assert.equal(await page.evaluate(() => window.fixture.sockets), 0);
  assert.deepEqual(errors, []);
  console.log("Large-text mounted regression passed: download denial, retry, transient failure, cancelled visit/permission, current download.");
} finally {
  await browser.close();
}
