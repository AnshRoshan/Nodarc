import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const source = dirname(fileURLToPath(import.meta.url));
const root = resolve(source, "../..");
import { createDemo, searchMessages, sendMessage, togglePin, addNote, removeNote, saveBrief, MAX_MESSAGES, MAX_NOTES, MAX_PINS } from "./demo-state.js";

const documents = {
  "INSTALL.txt": "README.md",
  "DEPLOY.txt": "DEPLOY.md",
  "SECURITY.txt": "SECURITY.md",
  "CONTRIBUTING.txt": "CONTRIBUTING.md",
  "LICENSE.txt": "LICENSE",
};
const pageFiles = [...Object.keys(documents), "demo-state.js", "demo.css", "demo.html", "demo.js", "index.html", "style.css"];
const assets = ["pwa-192.png", "favicon.svg"];
test("the lightweight standalone site stages only allowlisted files and exact documents", async () => {
  const work = await mkdtemp(join(tmpdir(), "nodarc-showcase-test-"));
  try {
    const output = join(work, "site");
    const build = () => spawnSync(process.execPath, [join(source, "build.mjs"), output], {encoding:"utf8"});
    const first = build();
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual((await readdir(output)).sort(), [...pageFiles, "assets"].sort());
    assert.deepEqual((await readdir(join(output,"assets"))).sort(), [...assets].sort());
    for (const file of assets) {
      assert.deepEqual(await readFile(join(output,"assets",file)), await readFile(join(root, "public", file)), file);
    }
    for (const [file, upstream] of Object.entries(documents))
      assert.deepEqual(await readFile(join(output, file)), await readFile(join(root, upstream)), file);
    const page = await readFile(join(output, "index.html"), "utf8");
    const base = "https://example.invalid/nodarc/";
    for (const [, asset] of page.matchAll(/\b(?:src|href)=["'](\.\/[^"']+)["']/g)) {
      assert.ok(new URL(asset, base).href.startsWith(base), asset);
      assert.ok((await lstat(join(output, asset))).isFile(), asset);
    }
    for (const file of [...pageFiles, ...assets.map(file => "assets/" + file)])
      assert.ok((await lstat(join(output, file))).isFile(), file);
    assert.match(page, /Content-Security-Policy/);
    assert.match(page, /connect-src 'none'/);
    assert.match(page, /<title>Nodarc/);
    assert.doesNotMatch(page, /cortex|scene\.glb|<script\b/i);
    assert.match(page, /href="\.\/demo\.html"/);
    const demo = await readFile(join(output,"demo.html"), "utf8");
    assert.match(demo, /interactive demo · simulated/i);
    assert.match(demo, /connect-src 'none'/);
    assert.match(demo, /No account, real teammates, or server connection/);
    assert.doesNotMatch(demo, /(?:src|stylesheet|action)=["']https?:\/\//i);
    assert.doesNotMatch(demo, /<form\b/i);
    for (const [, asset] of demo.matchAll(/\b(?:src|href)=["'](\.\/[^"']+)["']/g)) {
      const url = new URL(asset, base);
      assert.ok(url.href.startsWith(base), asset);
      assert.ok((await lstat(join(output, url.pathname.slice(new URL(base).pathname.length)))).isFile(), asset);
    }
    for (const file of ["demo.js","demo-state.js"]) {
      const js = await readFile(join(output,file),"utf8");
      assert.doesNotMatch(js, /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|localStorage|sessionStorage|indexedDB|sendBeacon)\b/);
      assert.doesNotMatch(js, /\.innerHTML\b|\.insertAdjacentHTML\b/);
    }
    assert.match(page, /no public hosted login/i);
    assert.doesNotMatch(page, /(?:src|stylesheet|action)=["']https?:\/\//i);
    assert.doesNotMatch(page, /<form\b/i);
    assert.match(page, /href="\.\/LICENSE\.txt"/);
    assert.notEqual(build().status, 0, "refuse overwrite of existing output");
    const bad = spawnSync(process.execPath, [join(source,"build.mjs"), join(source,"must-not-build")]);
    assert.notEqual(bad.status, 0, "refuse output within checkout");
  } finally {
    await rm(work, {recursive:true,force:true});
  }
});


test("demo conversations support scoped literal search, replies and group pins only", () => {
  const demo = createDemo();
  assert.deepEqual(searchMessages(demo,"launch","handoff").map(m=>m.id),[2]);
  assert.equal(searchMessages(demo,"general","handoff").length,0);
  assert.equal(searchMessages(demo,"launch","[.*]").length,0);
  const row=sendMessage(demo,"launch","  <b>fictional</b>  ",2);
  assert.equal(row.body,"<b>fictional</b>");assert.equal(row.replyTo,2);
  assert.equal(sendMessage(demo,"launch","Cross-room reply",6),null);
  assert.equal(sendMessage(demo,"brief","Not a conversation"),null);
  assert.equal(sendMessage(demo,"launch"," "),null);
  assert.equal(togglePin(demo,"mira",6),null);
  assert.equal(togglePin(demo,"launch",6),null);
  assert.equal(togglePin(demo,"launch",row.id),true);
  assert.equal(togglePin(demo,"launch",row.id),false);
  assert.deepEqual(demo.pins.launch,[1]);
});

test("demo enforces finite local data and fresh fixtures on reset", () => {
  const demo=createDemo();
  assert.equal(sendMessage(demo,"launch","x".repeat(801)),null);
  while(demo.threads.launch.length<MAX_MESSAGES)assert.ok(sendMessage(demo,"launch","fixture"));
  assert.equal(sendMessage(demo,"launch","capacity"),null);
  for(const row of demo.threads.launch.slice(1,MAX_PINS))assert.equal(togglePin(demo,"launch",row.id),true);
  assert.equal(togglePin(demo,"launch",demo.threads.launch[MAX_PINS].id),null);
  assert.ok(saveBrief(demo,"A new fictional document"));assert.equal(saveBrief(demo,"x".repeat(4001)),false);
  assert.equal(addNote(demo," "),null);
  while(demo.notes.length<MAX_NOTES)assert.ok(addNote(demo,"fixture note"));
  assert.equal(addNote(demo,"capacity"),null);
  assert.equal(removeNote(demo,1),true);assert.equal(removeNote(demo,1),false);
  const fresh=createDemo();
  assert.equal(fresh.threads.launch.length,5);assert.deepEqual(fresh.pins.launch,[1]);
  assert.equal(fresh.notes.length,3);assert.notEqual(fresh.brief,demo.brief);
});

test("demo has one static exit, contextual action menu and file Back", async () => {
  const html = await readFile(join(source, "demo.html"), "utf8");
  // Match the known static element without stripping markup or sanitizing HTML.
  // The Chromium check separately verifies the actual accessible link name.
  const exits = [...html.matchAll(/<a\b([^>]*\bid="exit-demo"[^>]*)>([\s\S]*?)<\/a>/gi)];
  assert.equal(exits.length, 1);
  assert.equal([...html.matchAll(/\bid="exit-demo"/g)].length, 1);
  assert.match(exits[0][1], /\bhref="\.\/index\.html"/);
  assert.match(exits[0][2], /\bExit demo\s*$/);

  const menu = html.match(/<div\b([^>]*\bid="action-sheet"[^>]*)>([\s\S]*?)<\/div>/i);
  assert.ok(menu, "context actions should live in a single popover");
  assert.match(menu[1], /\brole="menu"/);
  assert.match(menu[1], /\baria-label="Message actions"/);
  assert.match(menu[1], /\bpopover="manual"/);
  assert.match(menu[1], /\shidden\b/, "no context menu on first paint");
  assert.equal([...menu[2].matchAll(/\brole="menuitem"/g)].length, 2);
  assert.match(menu[2], /<button[^>]*id="action-reply"[^>]*>[\s\S]*?<span>Reply<\/span><\/button>/);
  assert.match(menu[2], /<button[^>]*id="action-pin"[^>]*>[\s\S]*?<span id="pin-action-label">Pin message<\/span><\/button>/);
  assert.doesNotMatch(menu[2], /<h[1-6]\b|\bid="action-preview"|\bdata-close\b/);
  for (const outside of [html.slice(0, menu.index), html.slice(menu.index + menu[0].length)]) {
    assert.doesNotMatch(outside, /<button\b[^>]*>\s*(Reply|(?:Un)?pin(?: message)?)\s*<\/button>/i);
  }
  assert.equal([...html.matchAll(/\bid="back-conversation"/g)].length, 1);
  assert.match(html, /<button[^>]*id="back-conversation"[^>]*aria-label="Back to conversation"[^>]*>/);

  // Dynamic message rows must use a single action entry point as well.
  const js = await readFile(join(source, "demo.js"), "utf8");
  const render = js.slice(js.indexOf("function renderMessages()"), js.indexOf("function renderPins()"));
  assert.match(render, /openActions\(msg\.id, more\)/);
  assert.doesNotMatch(render, /action\(\s*["'](?:Reply|(?:Un)?pin(?: message)?)["']/i);
});
