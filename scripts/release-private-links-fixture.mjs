// Called only by the manual disposable image/browser fixture. Every account,
// workspace and file here is synthetic; links remain scoped to its loopback.
import assert from "node:assert/strict";

const workspaceName = "Release fixture links";
const textName = "release-private-note.txt";
const boardName = "release-private-sketch.board";
const renamedText = "release-renamed-note.txt";
const renamedBoard = "release-renamed-sketch.board";
const privateText = "CortexPrivateFixtureAlpha";
const unavailable = "This file link is unavailable. Check its address and your current access.";
const positive = n => Number.isSafeInteger(n) && n > 0;

function requireOrigin(origin) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(new URL(origin).origin, origin);
}
export function fixtureFileLink(origin, id) {
  requireOrigin(origin);
  assert.match(id, /^[a-f0-9]{32}$/);
  return origin + "/#cortex-file=" + id;
}

async function upload(context, origin, workspaceId, name, mimeType, body) {
  requireOrigin(origin);
  assert.ok(positive(workspaceId));
  const response = await context.request.post(
    origin + "/api/files/upload?workspace_id=" + workspaceId,
    {
      multipart: { file: { name, mimeType, buffer: Buffer.from(body, "utf8") } },
      maxRedirects: 0,
      timeout: 10_000,
    },
  );
  assert.ok([200, 201].includes(response.status()), "Cannot seed fixture resource");
  const file = (await response.json()).file;
  assert.ok(positive(file?.id));
  assert.equal(file.workspace_id, workspaceId);
  assert.equal(file.path, name);
  fixtureFileLink(origin, file.doc_id);
  return file;
}

async function prepareLink(page, origin, file) {
  // Use the file tree's genuine context menu and prepare action, not the
  // resolver endpoint or a mock clipboard. A link must be the stable ID.
  await page.getByRole("navigation", { name: "Files", exact: true })
    .getByText(file.path, { exact: true }).click({ button: "right" });
  await page.getByText("Copy private file link…", { exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Prepare link", exact: true }).click();
  const link = dialog.getByLabel("Private link", { exact: true });
  await link.waitFor({ state: "visible" });
  assert.equal(await link.inputValue(), fixtureFileLink(origin, file.doc_id));
  const value = await link.inputValue();
  await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
  await dialog.waitFor({ state: "hidden" });
  return value;
}

// Keep the existing chat pages genuine and independent. Opening an editor
// updates shared localStorage pane preferences, so new pages in those same
// contexts would silently change the chat fixture's visible pane. These
// separate guarded contexts copy only the synthetic fixture session cookie.
async function isolatedView(browser, origin, source, width, newBrowserContext) {
  requireOrigin(origin);
  const view = await newBrowserContext(browser, origin, width);
  try {
    const cookies = await source.cookies(origin);
    assert.ok(cookies.length > 0, "Fixture auth missing");
    await view.context.addCookies(cookies);
    return view;
  } catch (error) {
    await view.context.close();
    throw error;
  }
}

async function linkPage(view, link) {
  const page = await view.context.newPage();
  page.setDefaultTimeout(30_000);
  const requests = [];
  page.on("request", request => requests.push({
    path: new URL(request.url()).pathname,
    method: request.method(),
  }));
  await page.goto(link, { waitUntil: "domcontentloaded" });
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Resolve link", exact: true }).waitFor();
  const fragment = new URL(link).hash;
  const input = await dialog.getByLabel("Workspace file link", { exact: true }).inputValue();
  // Arrival captures just the local fragment. It may not resolve it or
  // open a resource until the viewer explicitly chooses those actions.
  assert.equal(input, fragment);
  assert.equal(await page.evaluate(() => location.hash), "");
  assert.equal(requests.filter(r => r.path === "/api/file-links/resolve").length, 0);
  return { page, dialog, requests, view };
}

function resourceReads(visit, files) {
  const paths = new Set(files.flatMap(f => [
    "/api/files/" + f.id + "/raw", "/api/files/" + f.id + "/download",
  ]));
  return visit.requests.filter(r => paths.has(r.path));
}

async function resolveLink(visit) {
  await visit.dialog.getByRole("button", { name: "Resolve link", exact: true }).focus();
  await visit.page.keyboard.press("Enter");
}

async function openLink(visit, file, bothFiles) {
  await resolveLink(visit);
  const open = visit.dialog.getByRole("button", { name: "Open file", exact: true });
  await open.waitFor({ state: "visible" });
  assert.equal(visit.requests.filter(r => r.path === "/api/file-links/resolve" && r.method === "POST").length, 1);
  // Resolve is only a proposal. No protected raw request or open editor
  // before the separately authorized Open file action.
  assert.equal(resourceReads(visit, bothFiles).length, 0);
  assert.equal(await visit.page.locator("#workspace-detail").getByText(file.path, { exact: true }).count(), 0);
  await open.focus();
  await visit.page.keyboard.press("Enter");
  await visit.dialog.waitFor({ state: "hidden" });
  await visit.page.locator("#workspace-detail").getByText(file.path, { exact: true }).first().waitFor({ state: "visible" });
  if (file.kind === "binary") {
    await visit.page.locator("#workspace-detail .excalidraw canvas:visible").first().waitFor({ state: "visible" });
    assert.ok(resourceReads(visit, [file]).some(r => r.method === "GET"));
  } else {
    // A unique synthetic text token in the real editor, not just a file tab.
    await visit.page.locator("#workspace-detail .monaco-editor")
      .getByText(privateText, { exact: true }).first().waitFor({ state: "visible" });
  }
}

export async function openPrivateLinksFixture({ browser, manager, recipient, origin, groupId, groupName, ok, viewport, newBrowserContext }) {
  requireOrigin(origin);
  assert.ok(positive(groupId));
  const { workspace } = await ok(manager, origin, "POST", `/api/groups/${groupId}/workspaces`, { name: workspaceName });
  assert.ok(positive(workspace?.id));
  const text = await upload(manager, origin, workspace.id, textName, "text/plain", privateText);
  const board = await upload(manager, origin, workspace.id, boardName, "application/octet-stream",
    JSON.stringify({ type: "excalidraw", version: 2, source: "cortex", elements: [],
      appState: { viewBackgroundColor: "#ffffff" }, files: {} }));
  assert.equal(text.kind, "text");
  assert.equal(board.kind, "binary");

  // The manager derives both locators through ordinary Explorer controls.
  // Separate pages avoid changing the existing chat fixture's current pane.
  const sourceView = await isolatedView(browser, origin, manager, 1280, newBrowserContext);
  let textLink, boardLink;
  try {
    const source = await sourceView.context.newPage();
    source.setDefaultTimeout(30_000);
    await source.goto(origin + "/", { waitUntil: "domcontentloaded" });
    await source.getByRole("button", { name: "Switch space", exact: true }).click();
    await source.getByRole("button", { name: new RegExp(groupName) }).filter({ hasNotText: "actions" }).first().click();
    await source.getByRole("button", { name: "Switch project", exact: true }).click();
    await source.getByRole("button", { name: new RegExp(workspaceName) }).filter({ hasNotText: "actions" }).first().click();
    textLink = await prepareLink(source, origin, text);
    boardLink = await prepareLink(source, origin, board);
    assert.equal(sourceView.externalRequests(), 0, "Unexpected private-link external traffic");
  } finally { await sourceView.context.close(); }

  // Rename both resources without deriving new links. Existing stable links
  // must open the new rows, not the old paths or a recreated file.
  await ok(manager, origin, "PUT", `/api/files/${text.id}`, { path: renamedText });
  await ok(manager, origin, "PUT", `/api/files/${board.id}`, { path: renamedBoard });
  const detail = await ok(manager, origin, "GET", `/api/workspaces/${workspace.id}`);
  const files = [text, board].map((original, i) => {
    const row = detail.files.find(f => f.id === original.id);
    assert.equal(row?.doc_id, original.doc_id);
    assert.equal(row.path, i === 0 ? renamedText : renamedBoard);
    return row;
  });
  const visits = [], views = [];
  try {
    for (const [index, link] of [textLink, boardLink].entries()) {
      const view = await isolatedView(browser, origin, recipient, index === 0 ? 1280 : 390, newBrowserContext);
      views.push(view);
      const visit = await linkPage(view, link);
      visits.push(visit);
      await openLink(visit, files[index], files);
      if (index === 1) await viewport(visit.page, 390);
    }
    return { files, visits, links: [textLink, boardLink], workspaceId: workspace.id };
  } catch (error) {
    await Promise.all(views.map(view => view.context.close()));
    throw error;
  }
}

// Call only after the original group membership removal, with the already
// signed-in recipient. Check old visible views, direct reads and entirely
// fresh explicit resolution so a saved locator never becomes a share grant.
export async function verifyRevokedPrivateLinks({ browser, manager, recipient, origin, fixture, api, deny, eventually, newBrowserContext }) {
  const { files, visits, links, workspaceId } = fixture;
  await deny(recipient, origin, `/api/workspaces/${workspaceId}`);
  for (const file of files) {
    for (const route of ["raw", "download"]) {
      const path = `/api/files/${file.id}/${route}`;
      await deny(recipient, origin, path);
      assert.equal((await api(manager, origin, "GET", path)).status(), 200);
    }
  }
  for (const [index, visit] of visits.entries()) {
    const detail = visit.page.locator("#workspace-detail");
    await eventually(async () => (await detail.getByText(files[index].path, { exact: true }).count()) === 0);
    assert.equal(await detail.getByText(privateText, { exact: true }).count(), 0);
    assert.equal(await detail.locator(".excalidraw canvas:visible").count(), 0);
    assert.equal(visit.view.externalRequests(), 0, "Unexpected private-link external traffic");
    await visit.view.context.close();
  }
  for (const link of [...links, fixtureFileLink(origin, "0".repeat(32))]) {
    const view = await isolatedView(browser, origin, recipient, 390, newBrowserContext);
    try {
      const visit = await linkPage(view, link);
      await resolveLink(visit);
      const alert = visit.dialog.getByText(unavailable, { exact: true });
      await alert.waitFor({ state: "visible" });
      assert.equal(await alert.getAttribute("role"), "alert");
      assert.equal(visit.requests.filter(r => r.path === "/api/file-links/resolve" && r.method === "POST").length, 1);
      assert.equal(await visit.dialog.getByRole("button", { name: "Open file", exact: true }).count(), 0);
      assert.equal(resourceReads(visit, files).length, 0);
      const detail = visit.page.locator("#workspace-detail");
      assert.equal(await detail.getByText(privateText, { exact: true }).count(), 0);
      assert.equal(await detail.locator(".excalidraw canvas:visible").count(), 0);
      for (const file of files) assert.equal(await visit.page.getByText(file.path, { exact: true }).count(), 0);
      assert.equal(view.externalRequests(), 0, "Unexpected private-link external traffic");
    } finally { await view.context.close(); }
  }
}
