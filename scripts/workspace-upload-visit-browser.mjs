// Run with the workspace browser-test toolchain (esbuild, React, Playwright).
// No real files, credentials, network or backend. Exercise real WorkspaceApp,
// FileTree, native file chooser events and API/FormData serialization.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const { chromium } = require("playwright");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const result = await build({
  absWorkingDir: root, entryPoints: ["tests/fixtures/workspace-org-status.jsx"],
  bundle: true, write: false, jsx: "automatic", target: "es2022",
  nodePaths: [dirname(dirname(require.resolve("react/package.json")))],
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{ name: "fixture-editor", setup(b) {
    b.onResolve({ filter: /^\.\/EditorPane$/ }, () => ({ path: "editor", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export default function EditorPane(){return null}" }));
  } }],
});
const browser = await chromium.launch({ headless: true,
  ...(process.env.CORTEX_TEST_CHROMIUM ? { executablePath: process.env.CORTEX_TEST_CHROMIUM } : {}) });
const fixtureDir = await mkdtemp(resolve(tmpdir(), "cortex-picker-fixture-"));
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const origin = "https://workspace.example.invalid/";
  await page.route("**/*", route => route.request().isNavigationRequest() && route.request().url() === origin
    ? route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' }) : route.abort());
  await page.routeWebSocket("**/*", ws => ws.close());
  await page.goto(origin);
  await page.addScriptTag({ content: result.outputFiles[0].text });
  await page.evaluate(() => {
    const workspaces = ["alpha", "beta"].map((slug, i) => ({
      id: 10 + i, name: slug, slug, group_id: 4, created_by: 1,
    }));
    const org = { org: { id: 5, name: "Team", slug: "team" }, workspaces,
      groups: [{ id: 4, org_id: 5, name: "Team", scope: "org", created_by: 1, member_count: 1 }],
      members: [{ id: 1, email: "member@example.invalid", name: "Member", role: "user" }], isOwner: false };
    const json = value => new Response(JSON.stringify(value));
    window.writes = []; window.held = [];
    window.readStatus = 200;
    const polls = new Map();
    let timer = -1;
    const interval = window.setInterval.bind(window), clear = window.clearInterval.bind(window);
    window.setInterval = (callback, ms, ...args) => {
      if (ms !== 5000) return interval(callback, ms, ...args);
      const id = timer--; polls.set(id, () => callback(...args)); return id;
    };
    window.clearInterval = id => { if (!polls.delete(id)) clear(id); };
    window.poll = () => [...polls.values()].forEach(fn => fn());
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url, location.href);
      if (url.pathname === "/api/org") return json(org);
      const ws = workspaces.find(w => url.pathname === "/api/workspaces/" + w.id);
      if (ws) {
        if (window.readStatus !== 200) return new Response("{}", { status: window.readStatus });
        return json({ workspace: ws, files: [{ id: ws.id * 10, workspace_id: ws.id,
          path: ws.slug + "-folder/existing.txt", doc_id: "local", kind: "text", mime: null, size: 0 }] });
      }
      if (init?.method === "POST" && (url.pathname === "/api/files/upload" || url.pathname.endsWith("/import"))) {
        window.writes.push([url.pathname + url.search, init.body instanceof FormData ? init.body.get("file").name : init.body.name]);
        if (window.holdWrites) await new Promise(resolve => window.held.push(resolve));
        return json({ file: {}, files: [] });
      }
      return json({});
    };
    window.fixture.visit();
  });
  const folder = slug => page.getByText(slug + "-folder", { exact: true });
  await folder("alpha").waitFor();
  const go = async slug => {
    await page.evaluate(s => { history.pushState({}, "", "/" + s); window.dispatchEvent(new PopStateEvent("popstate")); }, slug);
    await folder(slug).waitFor();
  };
  const chooser = async (label, slug) => {
    if (slug) await folder(slug).click({ button: "right" });
    else await page.getByRole("button", { name: "Upload", exact: true }).click();
    const item = slug ? page.locator(".cx-pop").getByText(label, { exact: true })
      : page.getByRole("menuitem", { name: label, exact: true });
    const [picker] = await Promise.all([page.waitForEvent("filechooser"), item.click()]);
    return picker;
  };
  const selection = async (picker, names) => picker.element().evaluate((input, paths) => {
    const dt = new DataTransfer();
    for (const name of paths) dt.items.add(new File(["synthetic"], name));
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, names);
  const writes = () => page.evaluate(() => window.writes.slice());
  const flush = () => page.evaluate(() => new Promise(requestAnimationFrame));

  // A pending file, folder or ZIP selection may return after both switches.
  for (const label of ["Upload files…", "Upload folders…", "Import ZIP…"]) {
    const first = await chooser(label);
    await go("beta");
    if (label !== "Upload files…") await go("alpha");
    await selection(first, ["departed.txt"]);
    await flush(); assert.deepEqual(await writes(), [], label + " sent after visit loss");
    if (label === "Upload files…") await go("alpha");
  }

  // A second picker for the same visit must never reuse the first input.
  const replaced = await chooser("Upload files…");
  const currentFolder = await chooser("Upload folders…", "alpha");
  await selection(replaced, ["obsolete.txt"]); assert.deepEqual(await writes(), []);
  const dir = resolve(fixtureDir, "nested");
  await mkdir(dir); await writeFile(resolve(dir, "item.txt"), "synthetic");
  await currentFolder.setFiles(dir);
  const currentFiles = await chooser("Upload files…", "alpha");
  await currentFiles.setFiles({ name: "existing.txt", mimeType: "text/plain", buffer: Buffer.from("fixture") });
  const zip = await chooser("Import ZIP…");
  await zip.setFiles({ name: "archive.zip", mimeType: "application/zip", buffer: Buffer.from("fixture") });
  // Importing into a non-active workspace from its actions menu is intentional.
  await page.getByRole("button", { name: "Switch project" }).click();
  await page.getByRole("button", { name: "beta actions" }).click();
  const [sidebarChooser] = await Promise.all([page.waitForEvent("filechooser"),
    page.getByRole("menuitem", { name: "Import ZIP…" }).click()]);
  await sidebarChooser.setFiles({ name: "explicit.zip", mimeType: "application/zip", buffer: Buffer.from("fixture") });
  await page.mouse.click(1000, 750);
  assert.deepEqual(await writes(), [
    ["/api/files/upload?workspace_id=10", "alpha-folder/nested/item.txt"],
    ["/api/files/upload?workspace_id=10", "alpha-folder/existing (1).txt"],
    ["/api/workspaces/10/import", "archive.zip"],
    ["/api/workspaces/11/import", "explicit.zip"],
  ]);

  // Four in-flight requests cannot be rolled back. No fifth request, stale
  // toast or automatic retry may follow when the first four finish elsewhere.
  await page.evaluate(() => { window.holdWrites = true; });
  const batch = await chooser("Upload files…");
  await selection(batch, Array.from({ length: 7 }, (_, i) => i + ".txt"));
  assert.equal((await writes()).length, 8);
  await go("beta"); await go("alpha");
  await page.evaluate(() => { window.held.splice(0).forEach(release => release()); window.holdWrites = false; });
  await flush();
  assert.equal((await writes()).length, 8);
  assert.equal(await page.getByText("Uploaded 4 files", { exact: true }).count(), 0);
  const denied = page.getByText("Workspace files are no longer available.", { exact: true });
  const stale = page.getByText("Couldn’t refresh files. Showing the last file list.", { exact: true });
  const initial = page.getByText("Couldn’t load workspace files.", { exact: true });
  const retry = page.getByRole("button", { name: "Retry file list" });
  const poll = status => page.evaluate(status => { window.readStatus = status; window.poll(); }, status);
  const recover = async () => {
    await page.evaluate(() => { window.readStatus = 200; });
    await retry.click();
    await folder("alpha").waitFor();
  };

  // Same workspace and same visit, but the server explicitly took away the
  // file list. A stale chooser is still invalid even after an authorized retry.
  for (const [label, status] of [["Upload files…", 401], ["Upload folders…", 403], ["Import ZIP…", 404]]) {
    const stalePicker = await chooser(label);
    await poll(status); await denied.waitFor();
    await poll(503); await initial.waitFor();
    await recover();
    await selection(stalePicker, ["denied.txt"]);
    await flush();
    assert.equal((await writes()).length, 8, label + " was resurrected by a subsequent authorized retry");
  }

  // Transient read errors must not invalidate a legitimate choice.
  const transientPicker = await chooser("Upload files…");
  await poll(503); await stale.waitFor();
  await transientPicker.setFiles({ name: "transient.txt", mimeType: "text/plain", buffer: Buffer.from("fixture") });
  assert.deepEqual((await writes()).at(-1), ["/api/files/upload?workspace_id=10", "transient.txt"]);
  assert.equal((await writes()).length, 9);
  await recover();

  // Denying active Alpha does not invalidate a deliberate ZIP into Beta.
  await page.getByRole("button", { name: "Switch project" }).click();
  await page.getByRole("button", { name: "beta actions" }).click();
  const [betaPicker] = await Promise.all([page.waitForEvent("filechooser"),
    page.getByRole("menuitem", { name: "Import ZIP…" }).click()]);
  await page.mouse.click(1000, 750);
  await poll(403); await denied.waitFor();
  await betaPicker.setFiles({ name: "beta-still-valid.zip", mimeType: "application/zip", buffer: Buffer.from("fixture") });
  assert.equal((await writes()).length, 10);
  assert.deepEqual((await writes()).at(-1), ["/api/workspaces/11/import", "beta-still-valid.zip"]);
  await recover();

  // Explicit reauthorization does not resume a batch halted by prior denial.
  await page.evaluate(() => { window.holdWrites = true; });
  const deniedBatch = await chooser("Upload files…");
  await selection(deniedBatch, Array.from({ length: 7 }, (_, i) => "denial-" + i + ".txt"));
  assert.equal((await writes()).length, 14);
  await poll(403); await denied.waitFor();
  await recover();
  await page.evaluate(() => { window.held.splice(0).forEach(release => release()); window.holdWrites = false; });
  await flush();
  assert.equal((await writes()).length, 14, "queued uploads resumed after denial");
  assert.equal(await page.getByText("Uploaded 4 files", { exact: true }).count(), 0);
  const freshPicker = await chooser("Upload files…");
  await freshPicker.setFiles({ name: "fresh.txt", mimeType: "text/plain", buffer: Buffer.from("fixture") });
  assert.equal((await writes()).length, 15);
  assert.deepEqual((await writes()).at(-1), ["/api/files/upload?workspace_id=10", "fresh.txt"]);
  assert.deepEqual(errors, []);
  console.log("PASS: stale file/folder/ZIP choosers sent zero requests; current paths and targets preserved; queued requests stopped across switches and explicit same-visit denial/retry.");
} finally {
  await browser.close();
  await rm(fixtureDir, { recursive: true, force: true });
}
