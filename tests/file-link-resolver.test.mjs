import test from "node:test";
import assert from "node:assert/strict";
import { FileLinkResolver, fileLinkFragment, parseFileLinkFragment, fileLinkRequests, matchLocatedFile, localFileLinkInput, incomingFileLink, readLocatedWorkspace, prepareFileLink } from "../src/fileLinkResolver.ts";

const doc = "a".repeat(32), replacement = "b".repeat(32);
const fragment = "#cortex-file=" + doc;
const file = (extra = {}) => ({ id: 4, workspace_id: 3, doc_id: doc, path: "notes.md", kind: "text", mime: null, size: 3, ...extra });
const detail = (files = [file()], workspace = { id: 3, group_id: 2 }) => ({ files, workspace });
const location = (extra = {}) => ({ org_id: 1, group_id: 2, workspace_id: 3, file_id: 4, doc_id: doc, ...extra });
const unavailable = { location: null };
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function scope(extra = {}) {
  const owner = new AbortController();
  let live = true;
  return { owner, leave: () => { live = false; },
    value: { viewer: "fixture-user", role: "user", orgId: 1, groupId: 2, workspaceId: 3, signal: owner.signal, isCurrent: () => live, ...extra } };
}
function fixture(t, locate, extra = {}) {
  const state = scope(extra), calls = [];
  const resolver = new FileLinkResolver(state.value, (id, signal) => {
    calls.push({ id, signal }); return locate(id, signal);
  });
  t.after(() => resolver.dispose());
  return { ...state, calls, resolver };
}

test("fragment construction uses only selected file in current authorized workspace; no alias for legacy/copy/foreign rows", () => {
  const s = scope();
  assert.equal(fileLinkFragment(s.value, detail(), 4), fragment);
  assert.equal(fileLinkFragment(s.value, detail([file({ path: "renamed.txt" })]), 4), fragment);
  assert.equal(fileLinkFragment(s.value, detail([file({ doc_id: replacement })]), 4), "#cortex-file=" + replacement);
  for (const [d, id] of [
    [detail(), 1],
    [detail([file({ doc_id: "legacy-id" })]), 4],
    [detail([file({ doc_id: doc.toUpperCase() })]), 4],
    [detail([file({ workspace_id: 6 })]), 4],
    [detail([file()], { id: 3, group_id: 7 }), 4],
    [detail([file(), file({ id: 5 })]), 4], // malformed duplicate stable ID
    [detail([file(), file({ doc_id: replacement })]), 4], // duplicate row ID
  ]) assert.equal(fileLinkFragment(s.value, d, id), null);
  assert.equal(fileLinkFragment({ ...s.value, workspaceId: null }, detail(), 4), null);
  s.leave();
  assert.equal(fileLinkFragment(s.value, detail(), 4), null);
});

test("parse only exact canonical fragment; external URLs, paths, extra query, whitespace and encoded/legacy IDs are never followed", () => {
  assert.equal(parseFileLinkFragment(fragment), doc);
  for (const bad of [
    doc, "#cortex-file=" + doc.toUpperCase(), "#cortex-file=legacy",
    "#cortex-file=%61" + doc.slice(1), fragment + "&role=root",
    fragment + "\n", " " + fragment, fragment + " ",
    "https://foreign.invalid/" + fragment, "https://same-origin.invalid/" + fragment,
    "/api/files/" + fragment, "//foreign.invalid/" + fragment, "javascript:" + fragment,
    "#x=" + doc, "#" + fragment, "#cortex-file=" + "a".repeat(31), "#cortex-file=" + "a".repeat(33),
  ]) assert.equal(parseFileLinkFragment(bad), null);
});

test("encrypted locator adapter sends fixed same-origin POST with only canonical doc ID in body", async () => {
  const signal = new AbortController().signal, calls = [];
  const request = fileLinkRequests(async (...args) => { calls.push(args); return { location: location() }; });
  await request(doc, signal);
  assert.deepEqual(calls, [["/api/file-links/resolve", { method: "POST", body: { doc_id: doc }, signal }]]);
  assert.throws(() => request("legacy", signal));
  assert.equal(calls.length, 1);
});

test("authorized server proposal is location only and exact requested stable ID; org bound for member/admin, root may propose another org", async (t) => {
  const member = fixture(t, () => ({ location: location({ group_id: 9, workspace_id: 10 }) }));
  const result = await member.resolver.resolve(fragment);
  assert.deepEqual(result.location, location({ group_id: 9, workspace_id: 10 }));
  assert.equal(result.isCurrent(), true);
  assert.ok(Object.isFrozen(result.location));
  assert.deepEqual(Object.keys(result.location), ["org_id", "group_id", "workspace_id", "file_id", "doc_id"]);
  for (const role of ["user", "admin"]) {
    const other = fixture(t, () => ({ location: location({ org_id: 5 }) }), { role });
    assert.deepEqual(await other.resolver.resolve(fragment), unavailable);
  }
  const root = fixture(t, () => ({ location: location({ org_id: 5, group_id: 9, workspace_id: 10 }) }),
    { role: "root", orgId: null, groupId: null, workspaceId: null });
  const cross = await root.resolver.resolve(fragment);
  assert.equal(cross.location.org_id, 5);
  assert.equal(cross.isCurrent(), true);
  assert.equal(root.calls.length, 1);
});

test("missing, hidden, denied, stale, malformed and failed locator all expose same unavailable shape; invalid fragment sends no request", async (t) => {
  const invalid = fixture(t, () => { throw new Error("must not call"); });
  assert.deepEqual(await invalid.resolver.resolve("https://foreign.invalid/" + fragment), unavailable);
  assert.equal(invalid.calls.length, 0);
  for (const response of [
    { location: null },
    null,
    { location: location({ doc_id: replacement }) },
    { location: location({ file_id: 0 }) },
    { location: location({ workspace_id: "3" }) },
    { location: location({ group_id: 2.5 }) },
    { location: location({ org_id: -1 }) },
    { location: location({ file_id: Number.MAX_SAFE_INTEGER + 1 }) },
    { location: location({ path: "private.md" }) },
    { location: location(), role: "admin" },
  ]) {
    const f = fixture(t, () => response);
    assert.deepEqual(await f.resolver.resolve(fragment), unavailable);
  }
  for (const status of [400, 401, 403, 404, 500, undefined]) {
    const f = fixture(t, () => { throw Object.assign(new Error("sensitive path and user diagnostic"), { status }); });
    assert.deepEqual(await f.resolver.resolve(fragment), unavailable);
  }
});

test("new explicit resolution/invalid link/cancel invalidates prior results; ignored abort cannot admit late response", async (t) => {
  const slow = deferred();
  let calls = 0;
  const f = fixture(t, () => ++calls === 1 ? { location: location() } :
    calls === 2 ? slow.promise : { location: location({ doc_id: replacement }) });
  const first = await f.resolver.resolve(fragment);
  assert.equal(first.isCurrent(), true);
  const pending = f.resolver.resolve(fragment);
  assert.equal(first.isCurrent(), false);
  const current = await f.resolver.resolve("#cortex-file=" + replacement);
  assert.equal(f.calls[1].signal.aborted, true);
  assert.equal(current.location.doc_id, replacement);
  assert.equal(current.isCurrent(), true);
  slow.resolve({ location: location() });
  assert.deepEqual(await pending, unavailable);
  assert.deepEqual(await f.resolver.resolve("bad link"), unavailable);
  assert.equal(current.isCurrent(), false);
  const final = await f.resolver.resolve("#cortex-file=" + replacement);
  f.resolver.cancel();
  assert.equal(final.isCurrent(), false);
});

test("account/org/workspace switch aborts request and invalidates existing proposal, even when exact IDs return", async (t) => {
  const slow = deferred();
  const old = fixture(t, () => slow.promise);
  const pending = old.resolver.resolve(fragment);
  old.owner.abort();
  const switched = fixture(t, () => ({ location: location() }), { viewer: "fixture-other" });
  const again = fixture(t, () => ({ location: location({ file_id: 14 }) }));
  const switchedResult = await switched.resolver.resolve(fragment);
  const current = await again.resolver.resolve(fragment);
  slow.resolve({ location: location() });
  assert.deepEqual(await pending, unavailable);
  assert.equal(old.calls[0].signal.aborted, true);
  assert.equal(current.location.file_id, 14);
  switched.leave(); // missing synchronous abort still fails the live scope check
  assert.equal(switchedResult.isCurrent(), false);
  assert.deepEqual(await switched.resolver.resolve(fragment), unavailable);
  assert.equal(current.isCurrent(), true);
  again.owner.abort();
  assert.equal(current.isCurrent(), false);
});

test("fresh authorized destination must match org/group/workspace + exact numeric row and stable doc ID before offering a file", () => {
  const s = scope(), loc = location(), row = file();
  assert.equal(matchLocatedFile(loc, s.value, detail([row])), row);
  assert.equal(matchLocatedFile(loc, s.value, detail([file({ doc_id: replacement })])), null); // recreated same numeric ID
  assert.equal(matchLocatedFile(loc, s.value, detail([file({ id: 5 })])), null); // moved/copy
  assert.equal(matchLocatedFile(loc, s.value, detail([file(), file({ id: 6 })])), null);
  assert.equal(matchLocatedFile(loc, { ...s.value, orgId: 99 }, detail()), null);
  assert.equal(matchLocatedFile(loc, { ...s.value, groupId: 99 }, detail()), null);
  assert.equal(matchLocatedFile(loc, { ...s.value, workspaceId: 99 }, detail()), null);
  assert.equal(matchLocatedFile(loc, s.value, detail([row], { id: 3, group_id: 7 })), null);
  s.owner.abort();
  assert.equal(matchLocatedFile(loc, s.value, detail([row])), null);
});

const viewer = { email: "fixture-member", name: "Fixture Member", role: "user", mfa: false };
const org = (extra = {}) => ({
  org: {id: 1}, groups: [{id: 2, org_id: 1}], workspaces: [{id: 3, group_id: 2}],
  members: [{id: 11, email: viewer.email, role: "user"}], ...extra,
});

test("user-facing input accepts the exact installation URL and fragment, never foreign URLs or alternate query/path encodings", () => {
  const origin = "https://fixture.invalid:8443";
  assert.equal(localFileLinkInput(fragment, origin), fragment);
  assert.equal(localFileLinkInput(origin + "/" + fragment, origin), fragment);
  for (const bad of [origin + fragment, origin + "/x" + fragment, origin + "/?x=1" + fragment,
    "https://fixture.invalid/" + fragment, "https://other.invalid/" + fragment, origin + "//" + fragment,
    " " + origin + "/" + fragment, origin + "/" + fragment + " ", "/"+fragment, "javascript:"+fragment]) {
    assert.equal(localFileLinkInput(bad, origin), null);
  }
  assert.equal(incomingFileLink({pathname:"/",search:"",hash:fragment}), fragment);
  assert.equal(incomingFileLink({pathname:"/workspace",search:"",hash:fragment}), null);
  assert.equal(incomingFileLink({pathname:"/",search:"?other=1",hash:fragment}), null);
  assert.equal(incomingFileLink({pathname:"/",search:"",hash:"#invite=other"}), null);
});

test("fresh open verifies actual account twice, authorized org/group/workspace and the same exact file", async () => {
  const s = scope({viewer:"user:11"});
  const calls = [];
  const found = await readLocatedWorkspace(s.value, location(),
    signal => { calls.push(["me",signal]); return viewer; },
    (id,signal) => { calls.push(["org",id,signal]); return org(); },
    (id,signal) => { calls.push(["workspace",id,signal]); return detail(); });
  assert.equal(found.file.doc_id, doc);
  assert.deepEqual(calls.map(c => c.slice(0,-1)), [["me"],["org",undefined],["workspace",3],["me"]]);
  assert(calls.every(c => c.at(-1) === s.owner.signal));
  const readMe = async () => viewer;
  for (const badOrg of [org({members:[]}), org({members:[{id:11,email:"other",role:"user"}]}),
    org({members:[{id:11,email:viewer.email,role:"admin"}]}), org({org:{id:8}}), org({groups:[]}), org({workspaces:[]})]) {
    assert.equal(await readLocatedWorkspace(s.value, location(), readMe, async () => badOrg, async () => assert.fail()), null);
  }
  assert.equal(await readLocatedWorkspace(s.value, location({org_id:9}), async () => assert.fail(), async () => assert.fail(), async () => assert.fail()), null);
  assert.equal(await readLocatedWorkspace(s.value, location(), readMe, async () => org(),
    async () => detail([file({doc_id:replacement})])), null);
  let meRead = 0;
  assert.equal(await readLocatedWorkspace(s.value, location(), async () => ++meRead === 1 ? viewer : {...viewer,email:"other"},
    async () => org(), async () => detail()), null);
});

test("a root cross-org target is only staged using the exact selected org, never switched by locator", async () => {
  const s = scope({viewer:`root:${viewer.email}`,role:"root",orgId:null,groupId:null,workspaceId:null});
  const calls = [];
  const found = await readLocatedWorkspace(s.value, location(),
    async () => ({...viewer,role:"root"}),
    async id => { calls.push(id); return org({members:[]}); },
    async id => { calls.push(id); return detail(); });
  assert.equal(found.file.doc_id, doc);
  assert.deepEqual(calls,[1,3]);
  assert.equal(s.value.orgId,null);
  assert.equal(await readLocatedWorkspace(s.value, location(), async () => ({...viewer,role:"root",email:"other"}), async () => assert.fail(), async () => assert.fail()),null);
});

test("copy rechecks stable ID before revealing link, and an expired scope or session cannot complete pending reads", async () => {
  const s = scope({viewer:"user:11"});
  const me = async () => viewer, getOrg = async () => org();
  assert.equal(await prepareFileLink(s.value,file(),me,getOrg,async () => detail([file({path:"renamed.md"})])),fragment);
  assert.equal(await prepareFileLink(s.value,file(),me,getOrg,async () => detail([file({doc_id:replacement})])),null);
  const slow = deferred();
  const pending = prepareFileLink(s.value,file(),me,getOrg,async () => slow.promise);
  await new Promise(resolve=>setImmediate(resolve));
  s.leave();slow.resolve(detail());
  assert.equal(await pending,null);
  const denied = scope({viewer:"user:11"});
  assert.equal(await prepareFileLink(denied.value,file(),async () => null,async () => assert.fail(),async () => assert.fail()),null);
});
