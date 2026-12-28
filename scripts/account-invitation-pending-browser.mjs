// Opt-in mounted regression. NODE_PATH: test modules with esbuild,
// Playwright Core and application dependencies. NODARC_TEST_CHROMIUM:
// local Chromium binary. All requests and private-link data are synthetic.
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
    import { AccountInvitationsPanel } from "./src/AccountInvitationsPanel";
    createRoot(document.getElementById("root")).render(
      <ChakraProvider><AccountInvitationsPanel scope={{email:"manager",role:"admin",actorId:4,orgId:2,orgName:"Team"}} /></ChakraProvider>);
  ` },
  bundle: true, write: false, jsx: "automatic", target: "es2022", nodePaths: [packages],
  define: { "process.env.NODE_ENV": '"production"' },
});
const browser = await chromium.launch({ headless: true, executablePath: process.env.NODARC_TEST_CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  const origin = "https://team.example.invalid", errors = [], changes = [];
  const user = { email: "manager", role: "admin", id: 4, org_id: 2, org_name: "Team" };
  const now = Math.floor(Date.now()/1000), token = "c".repeat(64);
  const row = { id: "a".repeat(64), username: "new-member", created_at: now, expires_at: now+600 };
  let pending = [], listError = false;
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) throw Error("Unexpected external request");
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' });
    if (url.pathname === "/api/me") return route.fulfill({ json: user });
    if (url.pathname === "/api/admin/users") return route.fulfill({ json: { users: [user] } });
    if (url.pathname === "/api/org-invitations" && req.method() === "POST") {
      const action = req.postDataJSON();
      assert.equal(action.org_id, 2);
      if (action.action === "list") return listError ? route.fulfill({ status: 503 }) : route.fulfill({ json: { invitations: pending } });
      changes.push(action);
      if (action.action === "revoke") {
        assert.equal(action.id, row.id); pending = [];
        return route.fulfill({ json: { ok: true } });
      }
      if (action.action === "issue") {
        assert.equal(action.username, row.username); pending = [row];
        return route.fulfill({ status: 201, json: { invitation: row, token } });
      }
    }
    throw Error("Unexpected fixture request: " + req.method() + " " + url.pathname);
  });
  await page.goto(origin);
  await page.addScriptTag({ content: outputFiles[0].text });
  const input = page.getByRole("textbox", { name: "New member's login username" });
  const create = page.getByRole("button", { name: "Create invitation link" });
  const refresh = page.getByRole("button", { name: "Refresh pending invitations" });
  await refresh.click();
  await page.getByText("No pending invitations in this organization.").waitFor();
  await input.fill(" NEW-MEMBER ");
  listError = true; await create.click();
  await page.getByText("No invitation change was sent. Refresh pending invitations before trying again.").waitFor();
  assert.equal(await input.inputValue(), " NEW-MEMBER "); assert.deepEqual(changes, []);
  listError = false; await refresh.click();
  await page.getByText("No pending invitations in this organization.").waitFor();
  // Another manager issues a link after our explicit refresh. Creation should
  // stop at current-list preflight and not expose or replace the capability.
  pending = [row]; await create.click();
  await page.getByText(/The current list has a pending invitation/).waitFor();
  assert.equal(await create.isDisabled(), true);
  assert.equal(await input.inputValue(), " NEW-MEMBER "); assert.deepEqual(changes, []);
  await page.getByRole("button", { name: "Revoke invitation for new-member" }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click(); assert.deepEqual(changes, []);
  await page.getByRole("button", { name: "Revoke invitation for new-member" }).click();
  await page.getByRole("button", { name: "Confirm revoke", exact: true }).click();
  await page.getByText("Invitation revoked.").waitFor();
  assert.deepEqual(changes, [{ action: "revoke", org_id: 2, id: row.id }]);
  await create.click(); await page.getByRole("button", { name: "Copy private link" }).waitFor();
  assert.deepEqual(changes, [{ action: "revoke", org_id: 2, id: row.id }, { action: "issue", org_id: 2, username: row.username }]);
  assert.equal(await input.inputValue(), "");
  assert.equal(await page.getByText(token, { exact: false }).count(), 0);
  assert.doesNotMatch(await page.content(), new RegExp(token));
  assert.deepEqual(errors, []);
  console.log("PASS: mounted mobile invitation preflight, draft retention, explicit revoke and create, no capability in markup.");
} finally { await browser.close(); }
