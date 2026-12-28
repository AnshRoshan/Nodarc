import test from "node:test";
import assert from "node:assert/strict";
import { watchMembershipVisibility } from "../src/groupMembershipVisibility.ts";
import { changeMembership } from "../src/groupMembershipClient.ts";

function fixture(initial = "visible") {
  const doc = new EventTarget(), win = new EventTarget(), started = [], ended = [];
  doc.visibilityState = initial;
  const stop = watchMembershipVisibility(doc, win, controller => started.push(controller), () => {
    assert.ok(started.at(-1).signal.aborted, "invalidate in-flight work before clearing the UI");
    ended.push(true);
  });
  return {
    started, ended, stop,
    visible(state) { doc.visibilityState = state; doc.dispatchEvent(new Event("visibilitychange")); },
    page(type) { win.dispatchEvent(new Event(type)); },
  };
}

test("initial hidden tab performs no reads; each visible visit starts once", () => {
  const f = fixture("hidden");
  assert.equal(f.started.length, 0);
  f.page("pageshow"); f.visible("visible"); f.page("pageshow"); f.visible("visible");
  assert.equal(f.started.length, 1);
  f.visible("hidden"); f.page("pagehide");
  assert.equal(f.ended.length, 1);
  f.visible("visible");
  assert.equal(f.started.length, 1, "wait until pageshow even if visibility came first");
  f.page("pageshow"); f.visible("visible");
  assert.equal(f.started.length, 2); assert.notEqual(f.started[0], f.started[1]);
  assert.ok(!f.started[1].signal.aborted);
  f.stop(); f.visible("hidden"); f.visible("visible"); f.page("pageshow");
  assert.ok(f.started[1].signal.aborted); assert.equal(f.started.length, 2);
});

test("pagehide without visibilitychange invalidates a pending transfer before fresh membership resolves", async () => {
  const f = fixture();
  const scope = {groupId:7, orgId:5, actorRole:"user", actorEmail:"owner@example.invalid"};
  const group = { id:7, org_id:5, created_by:1, scope:"group" };
  const people = [{id:1, role:"user", email:scope.actorEmail}, {id:2, role:"user", email:"member@example.invalid"}];
  const detail = {group, member_ids:[1,2]};
  const snapshot = {detail, roster:people, actorId:1, canManage:true, canLeave:false};
  let release, writes = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const send = async (url, init) => {
    if (init.method) { writes++; throw new Error("Unexpected write"); }
    if (url === "/api/me") { await gate; return Response.json(people[0]); }
    if (url === "/api/org?org=5") return Response.json({ org:{id:5}, groups:[group], members:people });
    if (url === "/api/groups/7") return Response.json(detail);
    throw new Error("Unexpected read");
  };
  const pending = changeMembership(scope, snapshot, {kind:"transfer", memberId:2, expectedOwnerId:1},
    f.started[0].signal, send);
  f.page("pagehide"); f.page("pageshow"); release();
  await assert.rejects(pending, {name:"AbortError"});
  assert.equal(writes, 0); assert.equal(f.started.length, 2);
  f.stop();
});
