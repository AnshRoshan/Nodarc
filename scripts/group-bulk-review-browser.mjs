// Opt-in mounted UI check: NODE_PATH points to test modules (esbuild,
// Playwright Core and application dependencies). Set NODARC_TEST_CHROMIUM
// to a local Chromium binary. Only synthetic, intercepted requests are used.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const { chromium } = require("playwright-core");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packages = dirname(dirname(require.resolve("react/package.json")));
const { outputFiles } = await build({
  stdin: { loader: "jsx", resolveDir: root, contents: `
    import { createRoot } from "react-dom/client";
    import { ChakraProvider } from "@chakra-ui/react";
    import Dialog from "./src/GroupMembershipDialog";
    createRoot(document.getElementById("root")).render(
      <ChakraProvider><Dialog groupName="Team" groupScope="group"
        scope={{groupId:7,orgId:5,actorEmail:"manager@example.invalid",actorRole:"user"}}
        onChanged={()=>{}} onClose={()=>{}} onLeft={()=>{}} /></ChakraProvider>);
  ` },
  bundle: true, write: false, jsx: "automatic", target: "es2022",
  nodePaths: [packages], define: { "process.env.NODE_ENV": '"production"' },
});
const browser = await chromium.launch({ headless: true, executablePath: process.env.NODARC_TEST_CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  const origin = "https://team.example.invalid", errors = [], changes = [];
  const people = ["manager", "amy", "alex"].map((login, i) => ({
    id: i + 1, name: i ? "Alex" : "Owner", email: login + "@example.invalid", role: i === 2 ? "admin" : "user",
  }));
  const group = { id: 7, org_id: 5, scope: "group", name: "Team", created_by: 1 }, enrolled = [1];
  let actor = people[0], switchAfterFirst = false;
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) throw new Error("Unexpected external request");
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' });
    if (req.method() === "GET") {
      if (url.pathname === "/api/me") return route.fulfill({ json: actor });
      if (url.pathname === "/api/org") return route.fulfill({ json: { org: { id: 5 }, groups: [group], members: people, workspaces: [], isOwner: false } });
      if (url.pathname === "/api/groups/7") return route.fulfill({ json: { group, member_ids: enrolled, workspaces: [] } });
      if (url.pathname === "/api/groups/7/purpose") return route.fulfill({ json: { group_id: 7, org_id: 5, scope: "group", purpose: "", can_manage: true } });
      if (url.pathname === "/api/groups/7/audience") return route.fulfill({ status: 503 });
    }
    if (url.pathname === "/api/groups/7/members" && req.method() === "POST") {
      const { user_id } = req.postDataJSON(); changes.push(user_id); enrolled.push(user_id);
      if (switchAfterFirst) { switchAfterFirst = false; actor = people[2]; }
      return route.fulfill({ json: { ok: true } });
    }
    throw new Error("Unexpected fixture request: " + req.method() + " " + url.pathname);
  });
  await page.goto(origin); await page.addScriptTag({ content: outputFiles[0].text });
  const open = page.getByRole("button", { name: "Add everyone (2 left)", exact: true });
  const commit = page.getByRole("button", { name: "Add everyone", exact: true });
  const list = page.getByRole("list", { name: "Accounts to add" });
  await open.press("Enter"); await list.waitFor();
  assert.deepEqual(await list.getByRole("listitem").allTextContents(), ["Alex (amy@example.invalid)", "Alex (alex@example.invalid)"]);
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Review accounts to add");
  await page.keyboard.press("Tab"); assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Cancel");
  await page.keyboard.press("Enter"); await open.waitFor(); assert.deepEqual(changes, []);
  await open.press("Enter"); await list.waitFor(); people[2].name = "Renamed";
  await commit.press("Enter"); await page.getByText("Membership changed. Refresh and confirm again.").waitFor();
  await open.press("Enter"); assert.match(await list.textContent(), /Renamed \(alex@example.invalid\)/); assert.deepEqual(changes, []);
  // A different enrolled or not-enrolled org administrator may still be
  // authorized by the server. The old owner's reviewed batch must stop.
  switchAfterFirst = true; await commit.press("Enter");
  await page.getByText("Some additions may have completed. Refresh membership before trying again. Group access is unavailable.", { exact: true }).waitFor();
  assert.deepEqual(changes, [2]); assert.deepEqual(enrolled, [1, 2]);
  const retry = page.getByRole("button", { name: "Try again", exact: true });
  await retry.click(); await page.getByText("Group access is unavailable.", { exact: true }).waitFor();
  assert.deepEqual(changes, [2]);
  actor = people[0]; await retry.click();
  const remaining = page.getByRole("button", { name: "Add everyone (1 left)", exact: true });
  await remaining.waitFor(); assert.deepEqual(changes, [2]);
  await remaining.press("Enter"); await list.waitFor();
  assert.deepEqual(await list.getByRole("listitem").allTextContents(), ["Renamed (alex@example.invalid)"]);
  await commit.press("Enter"); await page.getByText("Members added.", { exact: true }).waitFor();
  assert.deepEqual(changes, [2, 3]); assert.deepEqual(enrolled, [1, 2, 3]); assert.deepEqual(errors, []);
  console.log("PASS: mobile keyboard review, exact accounts, cancel, stale labels, session-switch stop and explicit remaining-account review.");
} finally { await browser.close(); }
