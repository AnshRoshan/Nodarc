// Manual mounted regression: install esbuild and Playwright in a separate test
// toolchain, then NODE_PATH=<test modules> node scripts/workspace-org-status-browser.mjs.
// No running backend, credentials or external website. Real React shell + getOrg;
// the unrelated heavy editor is stubbed. All HTTP and WebSocket requests are isolated.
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
  absWorkingDir: root, entryPoints: ["tests/fixtures/workspace-org-status.jsx"],
  bundle: true, write: false, jsx: "automatic", target: "es2022", nodePaths: [packages],
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{ name: "fixture-editor", setup(b) {
    b.onResolve({ filter: /^\.\/EditorPane$/ }, () => ({ path: "editor", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export default function EditorPane(){return null}" }));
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
  const visit = (org, workspace, email) => page.evaluate(args => window.fixture.visit(...args), [org, workspace, email]);
  const pending = n => page.waitForFunction(n => window.fixture.reads.length === n, n);
  const settle = (i, status, name) => page.evaluate(args => window.fixture.settle(...args), [i, status, name]);
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  const empty = page.getByText("You're not in an org yet", { exact: true });
  const unavailable = page.getByRole("heading", { name: "Couldn’t load your workspace" });
  const denied = page.getByRole("heading", { name: "Workspace access unavailable" });

  await visit(5); await pending(1);
  await settle(0, 503); await unavailable.waitFor();
  assert.equal(await empty.count(), 0);
  assert.ok(!await page.getByText("private fixture detail").count());
  await retry.focus(); await page.keyboard.press("Enter"); await pending(2);
  await settle(1, 200); await empty.waitFor();
  assert.equal(await retry.count(), 0);

  // A late result from the departed visit cannot overwrite the current one.
  await visit(6); await pending(3);
  await visit(5); await pending(4);
  await settle(3, 200, "Current group"); await empty.waitFor({ state: "detached" });
  await page.getByLabel("Loading workspace").waitFor({ state: "detached" });
  await settle(2, 403);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await denied.count(), 0);

  // Refreshing an authorized visit may retain the workspace on transient error,
  // but a denial must unmount it. Retrying must not resurrect stale data.
  await visit(5, 100); await pending(5); await settle(4, 503);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await unavailable.count(), 0);
  await visit(5, 101); await pending(6); await settle(5, 403); await denied.waitFor();
  assert.equal(await empty.count(), 0);
  await retry.press("Space"); await pending(7); await settle(6, 503); await unavailable.waitFor();
  await retry.press("Enter"); await pending(8); await settle(7, 401); await denied.waitFor();
  await retry.press("Enter"); await pending(9); await settle(8, 404); await denied.waitFor();
  await retry.press("Enter"); await pending(10); await settle(9, 200); await empty.waitFor();
  // A→B→A: both the actor and the requested org are part of the visit.
  await visit(5, 201); await pending(11);
  await visit(6, undefined, "second@example.invalid"); await pending(12);
  await visit(5, 201); await pending(13);
  await settle(12, 503); await unavailable.waitFor();
  await settle(10, 200, "Former workspace"); await settle(11, 401);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await unavailable.waitFor(); assert.equal(await denied.count(), 0); assert.equal(await empty.count(), 0);
  await retry.press("Enter"); await pending(14);
  await page.evaluate(() => window.fixture.reads[13].resolve(new Response("{}", { status: 200 })));
  await unavailable.waitFor(); assert.equal(await empty.count(), 0);
  await retry.press("Enter"); await pending(15); await settle(14, 200); await empty.waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS: mounted initial failure, keyboard retry, genuine no-org, visit fence, transient refresh and access denial.");
} finally {
  await browser.close();
}
