import test from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { InvitationManager, managerTransport, normalizeInviteUsername, canShareInvitations, invitationClipboardWriter } from "../src/invitationManager.ts";

const scope = Object.freeze({ email: "fixture-admin", role: "admin", actorId: 4, orgId: 2, orgName: "Fixture org" });
const token = "f".repeat(64), id = "a".repeat(64);
const now = Math.floor(Date.now() / 1000);
const row = { id, username: "new-member", created_at: now, expires_at: now + 600 };
const origin = "https://fixture.invalid";
function fixture(t) {
  const calls = [], copies = [], views = [];
  let live = true, permitted = true, rows = [], next;
  const c = new InvitationManager(scope, {
    verify: async (s, signal) => {
      assert.deepEqual(s, scope);
      assert.ok(!signal.aborted);
      return permitted;
    },
    request: async (action, signal) => {
      assert.equal(action.org_id, scope.orgId);
      assert.ok(!signal.aborted);
      calls.push(action);
      if (next && (!next.action || action.action === next.action)) { const { fn } = next; next = undefined; return fn(action, signal); }
      if (action.action === "list") return { invitations: rows };
      if (action.action === "issue") { rows = [row]; return { invitation: row, token }; }
      if (action.action === "revoke") { rows = []; return { ok: true }; }
    },
  }, () => live, v => views.push(v));
  t.after(() => c.dispose());
  return { c, calls, copies, views, write: async value => { copies.push(await value); },
    changeRows: value => { rows = value; }, deny: () => { permitted = false; },
    leave: () => { live = false; c.dispose(); }, next: (fn, action) => { next = { fn, action }; } };
}

test("new link requires current refreshed scope and explicit normalized username / secure origin; private copy only", async t => {
  const f = fixture(t);
  assert.equal(f.calls.length, 0);
  await f.c.issue("new-member", origin, "create-link");
  assert.equal(f.calls.length, 0);
  await f.c.refresh();
  await f.c.issue("new-member", origin, "automatic");
  await f.c.issue("new-member", "http://fixture.invalid", "create-link");
  assert.equal(f.calls.length, 1);
  await f.c.issue(" New-Member ", origin, "create-link");
  assert.deepEqual(f.calls[2], { action: "issue", org_id: 2, username: "new-member" });
  assert.deepEqual(f.c.current.share, row);
  assert.doesNotMatch(JSON.stringify(f.c.current), new RegExp(token));
  assert.doesNotMatch(JSON.stringify(f.views), new RegExp(token));
  assert.doesNotMatch(inspect(f.c, { depth: 4 }), new RegExp(token));
  assert.equal(f.copies.length, 0);
  await f.c.copy(origin, f.write, "automatic");
  assert.equal(f.copies.length, 0);
  await f.c.copy(origin, f.write, "copy-privately");
  assert.equal(f.copies[0], origin + "/#invite=" + token);
  assert.equal(f.c.current.share, undefined);
  await f.c.copy(origin, f.write, "copy-privately");
  assert.equal(f.copies.length, 1);
  assert.deepEqual(f.calls.map(a => a.action), ["list", "list", "issue", "list"]);
});

test("pending metadata never restores a token; confirmed revoke scoped and discards matching capability", async t => {
  const f = fixture(t);
  f.changeRows([row]); await f.c.refresh();
  assert.equal(f.c.current.share, undefined);
  await f.c.revoke(row.id, "automatic");
  await f.c.revoke("b".repeat(64), "confirm-revoke");
  assert.equal(f.calls.length, 1);
  await f.c.revoke(id, "confirm-revoke");
  assert.deepEqual(f.c.current.rows, []);
  await f.c.issue(row.username, origin, "create-link");
  await f.c.revoke(id, "confirm-revoke");
  assert.equal(f.c.current.share, undefined);
  await f.c.copy(origin, f.write, "copy-privately"); assert.deepEqual(f.copies, []);
});

test("access changed or revoked before copy aborts without writing private link", async t => {
  const a = fixture(t); await a.c.refresh(); await a.c.issue(row.username, origin, "create-link");
  a.deny(); await a.c.copy(origin, a.write, "copy-privately");
  assert.equal(a.c.current.phase, "denied"); assert.equal(a.c.current.share, undefined); assert.equal(a.copies.length, 0);
  const b = fixture(t); await b.c.refresh(); await b.c.issue(row.username, origin, "create-link");
  b.changeRows([]); await b.c.copy(origin, b.write, "copy-privately");
  assert.equal(b.c.current.share, undefined); assert.equal(b.copies.length, 0);
});

test("late issue reply after actor or organization departure never exposes or copies token", async t => {
  const f = fixture(t); await f.c.refresh();
  let complete, observed;
  const waiting = new Promise(r => { observed = r; });
  f.next((_action, signal) => new Promise(r => { complete = r; signal.addEventListener("abort", () => {}); observed(); }), "issue");
  const op = f.c.issue(row.username, origin, "create-link"); await waiting;
  f.leave(); complete({ invitation: row, token }); await op;
  assert.equal(f.c.current.phase, "closed");
  assert.doesNotMatch(JSON.stringify(f.views), new RegExp(token));
  await f.c.copy(origin, f.write, "copy-privately"); assert.equal(f.copies.length, 0);
});

test("after uncertain mutation, no auto retry and no second mutation until explicit list recovery", async t => {
  const f = fixture(t); await f.c.refresh();
  f.next(() => { throw new Error("server did not confirm"); }, "issue");
  await f.c.issue(row.username, origin, "create-link");
  assert.equal(f.c.current.phase, "error");
  assert.match(f.c.current.message, /The change was not confirmed/);
  await f.c.issue(row.username, origin, "create-link");
  assert.deepEqual(f.calls.map(a => a.action), ["list", "list", "issue"]);
  await f.c.refresh(); assert.equal(f.c.current.phase, "ready");
});

test("clipboard failure retains only private capability for explicit retry, discard removes references", async t => {
  const f = fixture(t); await f.c.refresh(); await f.c.issue(row.username, origin, "create-link");
  await f.c.copy(origin, async () => { throw new Error("clipboard denied"); }, "copy-privately");
  assert.deepEqual(f.c.current.share, row);
  f.c.discardLink();
  assert.equal(f.c.current.share, undefined);
  await f.c.copy(origin, f.write, "copy-privately"); assert.equal(f.copies.length, 0);
});

test("strict response admission: invalid token, wrong username or metadata, and duplicate/oversized list fail closed", async t => {
  const f = fixture(t);
  for (const result of [
    { invitation: row, token: id }, { invitation: { ...row, username: "wrong" }, token },
    { invitation: { ...row, extra: "secret" }, token }, { invitation: row, token: token.toUpperCase() },
  ]) {
    await f.c.refresh();
    f.next(() => result, "issue");
    await f.c.issue(row.username, origin, "create-link");
    assert.equal(f.c.current.phase, "error");
    assert.equal(f.c.current.share, undefined);
  }
  for (const invitations of [[row, row], Array.from({ length: 101 }, () => row)]) {
    f.next(() => ({ invitations })); await f.c.refresh();
    assert.equal(f.c.current.phase, "error");
    assert.deepEqual(f.c.current.rows, []);
  }
});

test("manager transport: fixed same-origin JSON, correct marker, no cache, exact self+organization checks", async () => {
  const calls = [];
  let me = { email: scope.email, role: scope.role };
  let users = [{ id: scope.actorId, email: scope.email, role: scope.role, org_name: scope.orgName, org_id: scope.orgId }];
  const impl = managerTransport(async (path, opts) => {
    calls.push({ path, opts });
    if (path === "/api/me") return new Response(JSON.stringify(me));
    if (path === "/api/admin/users") return new Response(JSON.stringify({ users }));
    if (path === "/api/admin/orgs") return new Response(JSON.stringify({ orgs: [{ id: 2, name: "Fixture org" }] }));
    assert.equal(path, "/api/org-invitations"); return new Response(JSON.stringify({ invitations: [] }));
  });
  const signal = new AbortController().signal;
  assert.equal(await impl.verify(scope, signal), true);
  await impl.request({ action: "list", org_id: 2 }, signal);
  const request = calls.at(-1);
  assert.equal(request.opts.method, "POST");
  assert.equal(request.opts.headers["X-Cortex-Invite-Action"], "1");
  for (const call of calls) assert.deepEqual([call.opts.credentials, call.opts.cache, call.opts.redirect, call.opts.referrerPolicy], ["same-origin", "no-store", "error", "no-referrer"]);
  users = [{ ...users[0], org_id: 3 }]; assert.equal(await impl.verify(scope, signal), false);
  me = { email: scope.email, role: "root" };
  assert.equal(await impl.verify({ ...scope, role: "root" }, signal), true);
  assert.equal(await impl.verify({ ...scope, role: "root", orgId: 5 }, signal), false);
  assert.equal(await impl.verify(scope, signal), false);
});

test("username and root fragment origin restrictions", () => {
  assert.equal(normalizeInviteUsername("\u0085NEW-MEMBER\u0085"), "new-member");
  for (const value of ["", "space inside", "a\0b", "x".repeat(121), "\uD800"]) assert.equal(normalizeInviteUsername(value), null);
  for (const url of ["https://fixture.invalid", "http://localhost:3000", "http://127.0.0.1", "http://[::1]"]) assert.equal(canShareInvitations(url), true);
  for (const url of ["http://fixture.invalid", "https://fixture.invalid/path", "https://fixture.invalid?q=1", "https://foo@fixture.invalid", "https://fixture.invalid#x"]) assert.equal(canShareInvitations(url), false);
});

test("gesture-bound clipboard starts before verification yields and supplies only the verified private link", async t => {
  const f = fixture(t); await f.c.refresh(); await f.c.issue(row.username, origin, "create-link");
  let gesture = true, begun = 0, contents = [], completion, observed;
  const started = new Promise(r => { observed = r; });
  f.next((_action, signal) => new Promise(r => { completion = r; observed(); }));
  class DeferredItem { constructor(data) { this.data = data; } }
  const writer = invitationClipboardWriter({
    write(items) {
      assert.equal(gesture, true, "clipboard invocation must be in user gesture");
      begun++;
      return items[0].data["text/plain"].then(async blob => {
        assert.equal(blob.type, "text/plain"); contents.push(await blob.text());
      });
    },
    writeText() { assert.fail("do not replace promise-backed clipboard with a delayed writeText call"); },
  }, DeferredItem);
  const op = f.c.copy(origin, writer, "copy-privately");
  gesture = false;
  assert.equal(begun, 1);
  await started; assert.deepEqual(contents, []);
  await f.c.copy(origin, writer, "copy-privately"); assert.equal(begun, 1);
  completion({ invitations: [row] }); await op;
  assert.deepEqual(contents, [origin + "/#invite=" + token]);
  assert.equal(f.c.current.share, undefined);
});

test("deferred clipboard data never resolves to a capability if scope disappears or the invitation is revoked", async t => {
  for (const change of ["dispose", "revoke", "denied"]) {
    const f = fixture(t); await f.c.refresh(); await f.c.issue(row.username, origin, "create-link");
    let release, observed;
    const entered = new Promise(r => { observed = r; });
    f.next(() => new Promise(r => { release = r; observed(); }));
    let contents = [], refused;
    const refusal = new Promise(r => { refused = r; });
    class DeferredItem { constructor(data) { this.data = data; } }
    const writer = invitationClipboardWriter({
      write(items) { return items[0].data["text/plain"].then(
        async blob => { contents.push(await blob.text()); },
        () => { refused(); throw new Error("refused"); }
      ); }
    }, DeferredItem);
    const op = f.c.copy(origin, writer, "copy-privately");
    await entered;
    if (change === "dispose") { f.leave(); await refusal; } // abort even before the server response
    if (change === "denied") f.deny();
    release({ invitations: change === "revoke" ? [] : [row] }); await op; await refusal;
    assert.deepEqual(contents, []); assert.equal(f.c.current.share, undefined);
  }
});

test("legacy clipboard writer waits for verified content and cannot copy after scope cancellation",async t=>{
  const f = fixture(t);await f.c.refresh();await f.c.issue(row.username, origin, "create-link");
  const writes=[];
  const writer = invitationClipboardWriter({ writeText: async text => { writes.push(text); } }, undefined);
  await f.c.copy(origin,writer,"copy-privately");
  assert.deepEqual(writes,[origin + "/#invite=" + token]);
  assert.equal(invitationClipboardWriter(undefined,undefined),null);
  const abort = new AbortController();
  const pending = writer(Promise.resolve("private-fixture"),abort.signal);
  abort.abort(); await assert.rejects(pending);
  assert.equal(writes.length,1);
});

test("unsupported promised ClipboardItem may fall back before any native write, but platform denial never retries",async t=>{
  const a=fixture(t); await a.c.refresh(); await a.c.issue(row.username,origin,"create-link");
  let native=0, copied=[];
  const clipboard={write:async()=>{native++;throw new Error("platform denied");},
    writeText:async value=>{copied.push(value);}};
  class UnsupportedItem { constructor() { throw new TypeError("Promise contents unsupported"); } }
  await a.c.copy(origin,invitationClipboardWriter(clipboard,UnsupportedItem),"copy-privately");
  assert.equal(native,0); assert.deepEqual(copied,[origin + "/#invite=" + token]);
  const b=fixture(t); await b.c.refresh(); await b.c.issue(row.username,origin,"create-link");
  class SupportedItem { constructor(data) { this.data=data; } }
  await b.c.copy(origin,invitationClipboardWriter(clipboard,SupportedItem),"copy-privately");
  assert.equal(native,1); assert.equal(copied.length,1);
  assert.deepEqual(b.c.current.share,row,"user may deliberately retry after a denied platform write");
});

test("known pending username prevents duplicate creation, including normalized casing", async t => {
  const f=fixture(t); f.changeRows([row]); await f.c.refresh();
  await f.c.issue(" New-Member ",origin,"create-link");
  assert.deepEqual(f.calls.map(a=>a.action),["list"]);
  assert.deepEqual(f.c.current.rows,[row]);
  assert.match(f.c.current.message,/already pending/);
  assert.equal(f.c.current.share,undefined);
  // A deliberate revoke followed by a deliberate creation remains possible.
  await f.c.revoke(row.id,"confirm-revoke"); await f.c.issue(row.username,origin,"create-link");
  assert.deepEqual(f.calls.map(a=>a.action),["list","revoke","list","issue"]);
});

test("another manager's newly pending invitation is detected just before issuing", async t => {
  const f=fixture(t); await f.c.refresh(); f.changeRows([row]);
  await f.c.issue("NEW-MEMBER",origin,"create-link");
  assert.deepEqual(f.calls.map(a=>a.action),["list","list"]);
  assert.deepEqual(f.c.current.rows,[row]); assert.equal(f.c.current.share,undefined);
  assert.match(f.c.current.message,/already pending/);
});

test("failed or departed invitation preflight never dispatches an issue", async t => {
  const f=fixture(t); await f.c.refresh();
  f.next(()=>{throw Error("preflight unavailable")}, "list");
  await f.c.issue(row.username,origin,"create-link");
  assert.equal(f.c.current.phase,"error");
  assert.match(f.c.current.message,/No invitation change was sent/);
  assert.deepEqual(f.calls.map(a=>a.action),["list","list"]);
  const lost=fixture(t); await lost.c.refresh();
  lost.next(()=>{lost.deny();return{invitations:[]}}, "list");
  await lost.c.issue(row.username,origin,"create-link");
  assert.equal(lost.c.current.phase,"denied");
  assert.deepEqual(lost.calls.map(a=>a.action),["list","list"]);
  const gone=fixture(t); await gone.c.refresh();
  let resolve, observed;
  const entered=new Promise(r=>{observed=r});
  gone.next(()=>new Promise(r=>{resolve=r;observed()}),"list");
  const pending=gone.c.issue(row.username,origin,"create-link");
  await entered;gone.leave();resolve({invitations:[]});await pending;
  assert.equal(gone.c.current.phase,"closed");
  assert.deepEqual(gone.calls.map(a=>a.action),["list","list"]);
});
