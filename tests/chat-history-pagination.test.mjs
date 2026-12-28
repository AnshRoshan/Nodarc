import test from "node:test";
import assert from "node:assert/strict";
import { ChatHistoryPagination, chatHistoryRequests, HISTORY_PAGE_SIZE, LIVE_CHAT_LIMIT } from "../src/chatHistoryPagination.ts";

const row = (id, extra = {}) => ({ id, body: `msg-${id}`, author: "Teammate", email: "fixture", created_at: 100, edited_at: null, reactions: [], ...extra });
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => row(a + i));
const page = (messages, has_more = false) => ({ messages, has_more, next_before_id: has_more ? messages[0]?.id : null });
const ids = (messages) => messages.map((m) => m.id);
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function fixture(t, responder, target = { kind: "group", id: 3 }, viewer = "account-a", orgId = 7) {
  const abort = new AbortController(), calls = [], views = [];
  let active = true;
  const scope = { viewer, orgId, target, signal: abort.signal, isCurrent: () => active };
  const controller = new ChatHistoryPagination(scope, (before, limit, signal) => {
    calls.push({ before, limit, signal });
    return responder(before, limit, signal);
  }, (view) => views.push(view));
  t.after(() => controller.dispose());
  return { controller, calls, views, scope, abort, stop: () => { active = false; } };
}

test("encrypted adapter fixes group or DM + resolved org; positive bounded GET only", async () => {
  const signal = new AbortController().signal, calls = [];
  const fetch = async (...args) => { calls.push(args); return page([]); };
  const scope = { viewer: "fixture", orgId: 7, target: { kind: "group", id: 3 }, signal, isCurrent: () => true };
  await chatHistoryRequests(scope, fetch)(101, 50, signal);
  await chatHistoryRequests({ ...scope, target: { kind: "dm", id: 5 } }, fetch)(301, 100, signal);
  assert.deepEqual(calls, [
    ["/api/chat-history/groups/3?limit=50&before_id=101", { method: "GET", signal }],
    ["/api/chat-history/dms/5?limit=100&before_id=301&org=7", { method: "GET", signal }],
  ]);
  assert.throws(() => chatHistoryRequests(scope, fetch)(0, 50, signal));
  assert.throws(() => chatHistoryRequests(scope, fetch)(1, 101, signal));
  assert.throws(() => chatHistoryRequests({ ...scope, orgId: 0 }, fetch));
});

test("first older click anchors oldest accepted live ID; late inserts rotate live without losing known timeline; stable cursor and zero read-marker mutation", async (t) => {
  const delayed = deferred();
  const h = fixture(t, (before) => before === 101 ? delayed.promise : page(range(1, 50)));
  const c = h.controller;
  assert.equal(c.current.status, "waiting-for-live");
  assert.equal(await c.loadOlder(), false);
  c.replaceLive(range(101, 400));
  assert.equal(c.current.live.length, LIVE_CHAT_LIMIT);
  assert.equal(c.current.latestLiveId, 400);
  assert.equal(c.current.canLoadOlder, true);
  const work = c.loadOlder();
  assert.equal(c.current.status, "loading");
  assert.equal(await c.loadOlder(), false);
  c.replaceLive(range(103, 402)); // newer messages since request; accepted old rows age out
  assert.deepEqual(ids(c.current.older), [101, 102]);
  delayed.resolve(page(range(51, 100), true));
  assert.equal(await work, true);
  assert.deepEqual(ids(c.current.messages), ids(range(51, 402)));
  assert.deepEqual(ids(c.current.live), ids(range(103, 402)));
  assert.equal(c.current.nextBeforeId, 51);
  assert.equal(c.current.latestLiveId, 402);
  assert.equal(c.current.change, "prepend");
  assert.equal(c.current.prependedCount, HISTORY_PAGE_SIZE);
  await c.loadOlder();
  assert.deepEqual(ids(c.current.messages), ids(range(1, 402)));
  assert.equal(c.current.latestLiveId, 402);
  assert.equal(c.current.canLoadOlder, false);
  assert.equal(c.current.nextBeforeId, null);
  assert.deepEqual(h.calls.map(({ before, limit }) => [before, limit]), [[101, 50], [51, 50]]);
});

test("deleted numeric boundary is still exclusive; confirmed deletion fences old page and continues without resurrections", async (t) => {
  const old = deferred();
  let calls = 0;
  const h = fixture(t, () => ++calls === 1 ? page(range(51, 100), true) :
    calls === 2 ? old.promise : page([row(1), row(49)]));
  const c = h.controller;
  c.replaceLive(range(101, 400));
  await c.loadOlder();
  assert.equal(c.current.nextBeforeId, 51);
  const pending = c.loadOlder();
  c.removeConfirmedMessage(51);
  c.removeConfirmedMessage(101);
  assert.equal(h.calls[1].signal.aborted, true);
  assert.equal(c.current.nextBeforeId, 51);
  assert.equal(c.current.messages.some((m) => m.id === 51 || m.id === 101), false);
  await c.loadOlder();
  old.resolve(page(range(1, 50)));
  assert.equal(await pending, false);
  assert.deepEqual(h.calls.map((x) => x.before), [101, 51, 51]);
  assert.ok(c.current.messages.some((m) => m.id === 49));
  assert.equal(c.current.messages.some((m) => m.id === 50 || m.id === 51 || m.id === 101), false);
});

test("authoritative backfilled live range replaces older snapshots with fresh text/reactions and removes absent historical IDs", async (t) => {
  const h = fixture(t, () => page(range(51, 100), true));
  const c = h.controller;
  c.replaceLive(range(101, 400));
  await c.loadOlder();
  const newer = range(99, 400).filter((m) => m.id !== 100 && m.id !== 350);
  const edit = row(99, { body: "fresh edit", edited_at: 101, reactions: [{ emoji: "👍", count: 2, mine: true }] });
  newer[0] = edit;
  c.replaceLive(newer);
  assert.deepEqual(c.current.messages.find((m) => m.id === 99), edit);
  assert.equal(c.current.messages.some((m) => m.id === 100 || m.id === 350), false);
  assert.equal(c.current.messages.filter((m) => m.id === 99).length, 1);
  assert.equal(c.current.older.at(-1).id, 98);
  assert.equal(c.current.nextBeforeId, 51);
  assert.equal(c.current.latestLiveId, 400);
});

test("large disjoint live window or authoritative short/empty result resets pages and pending response, never implies gap is filled", async (t) => {
  const delayed = deferred();
  const h = fixture(t, () => delayed.promise);
  const c = h.controller;
  c.replaceLive(range(101, 400));
  const work = c.loadOlder();
  c.replaceLive(range(1001, 1300));
  assert.equal(h.calls[0].signal.aborted, true);
  assert.equal(c.current.windowReset, true);
  assert.equal(c.current.nextBeforeId, 1001);
  assert.equal(c.current.older.length, 0);
  delayed.resolve(page(range(51, 100), true));
  assert.equal(await work, false);
  assert.deepEqual(ids(c.current.messages), ids(range(1001, 1300)));
  c.replaceLive([row(1300)]);
  assert.equal(c.current.canLoadOlder, false);
  assert.equal(c.current.windowReset, false);
  c.replaceLive([]);
  assert.equal(c.current.latestLiveId, null);
  assert.deepEqual(c.current.messages, []);
});

test("A -> B -> A session/org/peer switches cannot admit late responses; group/DM same IDs are separate", async (t) => {
  const pending = deferred(), old = fixture(t, () => pending.promise);
  old.controller.replaceLive(range(101, 400));
  const request = old.controller.loadOlder();
  old.abort.abort();
  const dm = fixture(t, () => page([row(100, { body: "dm-only" })]), { kind: "dm", id: 3 });
  dm.controller.replaceLive(range(101, 400));
  await dm.controller.loadOlder();
  const again = fixture(t, () => page([row(100, { body: "new visit" })]));
  again.controller.replaceLive(range(101, 400));
  await again.controller.loadOlder();
  pending.resolve(page([row(100, { body: "stale first visit" })]));
  assert.equal(await request, false);
  assert.equal(old.calls[0].signal.aborted, true);
  assert.deepEqual(old.controller.current.messages, []);
  assert.equal(dm.controller.current.older[0].body, "dm-only");
  assert.equal(again.controller.current.older[0].body, "new visit");
  // Even if an integration misses abort, the live scope guard hides and
  // refuses the old response rather than matching only identical IDs.
  const stale = deferred(), missed = fixture(t, () => stale.promise, { kind: "dm", id: 4 }, "account-b", 8);
  missed.controller.replaceLive(range(201, 500));
  const waiting = missed.controller.loadOlder();
  missed.stop();
  assert.equal(missed.controller.current.status, "closed");
  stale.resolve(page([row(200)]));
  assert.equal(await waiting, false);
  assert.deepEqual(missed.controller.current.messages, []);
});

test("reset older after local mutation or clear fences late read and preserves accepted live markers", async (t) => {
  const first = deferred(), second = deferred();
  let n = 0;
  const h = fixture(t, () => (++n === 1 ? first.promise : second.promise));
  const c = h.controller;
  c.replaceLive(range(101, 400));
  const read1 = c.loadOlder();
  c.resetOlder();
  assert.equal(h.calls[0].signal.aborted, true);
  assert.equal(c.current.latestLiveId, 400);
  const read2 = c.loadOlder();
  first.resolve(page(range(51, 100), true));
  assert.equal(await read1, false);
  assert.equal(c.current.status, "loading");
  c.clearConfirmed();
  assert.equal(h.calls[1].signal.aborted, true);
  second.resolve(page(range(51, 100), true));
  assert.equal(await read2, false);
  assert.deepEqual(c.current.messages, []);
  assert.equal(c.current.latestLiveId, null);
  assert.equal(c.current.canLoadOlder, false);
});

test("invalid cursors, duplicate IDs, foreign poll shape and malformed metadata cannot alter state; explicit retry keeps same bound", async (t) => {
  const valid = page([row(100)]);
  const replies = [
    page([row(100), row(100)]),
    page([row(101)]),
    { ...page(range(51, 100), true), next_before_id: 101 },
    { ...page([row(100)]), has_more: true, next_before_id: 100 },
    page([row(100, { reactions: [{ emoji: "x", count: 2, mine: "yes" }] })]),
    page([row(100, { poll: { options: [{ position: 1, label: "yes", votes: 0 }, { position: 2, label: "no", votes: 1 }], my_choice: 2 } })]),
    valid,
  ];
  const h = fixture(t, () => replies.shift(), { kind: "dm", id: 3 });
  h.controller.replaceLive(range(101, 400));
  for (let i = 0; i < 6; i++) {
    assert.equal(await h.controller.loadOlder(), false);
    assert.equal(h.controller.current.status, "error");
    assert.equal(h.controller.current.nextBeforeId, 101);
    assert.equal(h.controller.current.older.length, 0);
    assert.equal(h.controller.current.latestLiveId, 400);
  }
  assert.equal(await h.controller.loadOlder(), true);
  assert.deepEqual(ids(h.controller.current.older), [100]);
  assert.ok(h.calls.every((x) => x.before === 101));
});

test("group poll/reactions and neutral attribution survive history projection without extra untyped fields, auth loss erases all snapshots", async (t) => {
  const poll = { options: [{ position: 1, label: "yes", votes: 2 }, { position: 2, label: "no", votes: 0 }], my_choice: 1 };
  let deny = false;
  const h = fixture(t, () => {
    if (deny) throw Object.assign(new Error("sensitive diagnostic"), { status: 403 });
    return page([...range(51, 99), row(100, { author: "Former member", email: "", poll, reactions: [{ emoji: "👍", mine: true, count: 2 }], privateExtra: "ignored" })], true);
  });
  const c = h.controller;
  c.replaceLive(range(101, 400));
  await c.loadOlder();
  const last = c.current.older.at(-1);
  assert.deepEqual(last.poll, poll);
  assert.equal(last.email, "");
  assert.equal(last.author, "Former member");
  assert.deepEqual(last.reactions, [{ emoji: "👍", mine: true, count: 2 }]);
  assert.equal("privateExtra" in last, false);
  deny = true;
  assert.equal(await c.loadOlder(), false);
  assert.equal(c.current.status, "unavailable");
  assert.doesNotMatch(c.current.message, /sensitive/);
  assert.deepEqual(c.current.messages, []);
  assert.equal(c.current.latestLiveId, null);
  c.replaceLive(range(101, 400));
  assert.deepEqual(c.current.messages, []);
  assert.equal(await c.loadOlder(), false);
});

test("history preserves only valid native parent IDs, never copied parent data", async (t) => {
  const h = fixture(t, () => page([
    row(47, { reply_to: 99 }), row(48, { reply_to: "4" }), row(49, { reply_to: 5, parent_body: "not a quote" }),
    row(50, { reply_to: null }),
  ]));
  h.controller.replaceLive(range(101, 400));
  assert.equal(await h.controller.loadOlder(), true);
  assert.deepEqual(h.controller.current.older.map(row => row.reply_to), [undefined, undefined, 5, undefined]);
  assert.equal("parent_body" in h.controller.current.older[2], false);
  assert.equal(h.controller.current.latestLiveId, 400);
});

test("the opt-in history adapter sends the paging marker and preserves bounded/legacy reaction metadata",async(t)=>{
  const signal=new AbortController().signal;
  const calls=[];
  const scope={viewer:"fixture",orgId:7,target:{kind:"group",id:3},signal,isCurrent:()=>true};
  await chatHistoryRequests(scope,async(...args)=>{calls.push(args)},true)(101,50,signal);
  assert.deepEqual(calls[0],[ "/api/chat-history/groups/3?limit=50&before_id=101",
    {method:"GET",signal,headers:{"X-Cortex-Reaction-Pages":"1"}} ]);
  const rs=Array.from({length:32},(_,i)=>({emoji:`r${String(i).padStart(2,"0")}`,count:1,mine:false}));
  const h=fixture(t,()=>({...page([
    row(99,{reactions:rs,reaction_overflow:3,reaction_next_offset:32}),
    row(100,{reactions:[],reaction_overflow:0}),
  ]),reaction_limit:32}));
  h.controller.replaceLive(range(101,400));
  assert.equal(await h.controller.loadOlder(),true);
  assert.equal(h.controller.current.older[0].reaction_next_offset,32);
  assert.equal(h.controller.current.older[0].reaction_overflow,3);
  assert.equal(h.controller.current.older[1].reaction_next_offset,null);
  const old=fixture(t,()=>page([row(100,{reactions:[...rs,{emoji:"zz",count:1,mine:false}]})]));
  old.controller.replaceLive(range(101,400));assert.equal(await old.controller.loadOlder(),true);
  assert.equal(old.controller.current.older[0].reactions.length,33);
  assert.equal(old.controller.current.older[0].reaction_next_offset,undefined);
});
