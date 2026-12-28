import assert from "node:assert/strict";
import test from "node:test";
import {
  applyReadMarkers,
  chatOverviewRosterKey,
  projectChatOverview,
  advanceNotificationLedger,
  emptyNotificationLedger,
  visibleInboxEvents,
  chatReadStorageKey,
  overviewThreads,
  seedReadMarkers,
  viewedOverviewKey,
} from "../src/chatOverviewScope.ts";

const group = (id, last, unread = 1) => ({
  group_id: id,
  name: `Group ${id}`,
  scope: "group",
  last_id: last,
  last_sender: 2,
  body: "message",
  at: 1,
  unread,
});
const data = {
  gs: { ...group(99, 100), body: "unkeyed" },
  gss: [group(1, 18), group(2, 5)],
  dms: [
    { peer_id: 1, last_id: 8, last_sender: 1, body: "dm", at: 1, unread: 2 },
  ],
};

test("only explicit group/peer IDs identify notification targets and their counts", () => {
  const summaries = overviewThreads(data);
  assert.deepEqual(
    summaries.map(({ key, target }) => [key, target]),
    [
      ["g:1", { kind: "group", groupId: 1 }],
      ["g:2", { kind: "group", groupId: 2 }],
      ["dm:1", { kind: "dm", userId: 1 }],
    ],
  );
  assert.equal(
    summaries.reduce((n, { summary }) => n + summary.unread, 0),
    4,
  );
  assert.equal(applyReadMarkers(data, {}).gs, null);
});

test("scope read positions by org and viewer, with no migration of ambiguous old shared state", () => {
  const k = chatReadStorageKey("viewer", 42);
  assert.notEqual(k, chatReadStorageKey("peer", 42));
  assert.notEqual(k, chatReadStorageKey("viewer", 99));
  assert.notEqual(k, "cortex-chat-read");
});

test("seed newly seen thread IDs without modifying existing positions and floor delayed unread summaries", () => {
  const initial = { "g:1": 9 };
  assert.deepEqual(seedReadMarkers(data, initial), {
    "g:1": 9,
    "g:2": 5,
    "dm:1": 8,
  });
  assert.deepEqual(initial, { "g:1": 9 });
  const projected = applyReadMarkers(data, { "g:1": 18, "dm:1": 2 });
  assert.equal(projected.gss[0].unread, 0);
  assert.equal(projected.gss[1].unread, 1);
  assert.equal(projected.dms[0].unread, 2);
});

test("a list, unresolved target, and a newer unread row never suppress that conversation's notifications", () => {
  const read = { "g:1": 17, "dm:1": 8 };
  assert.equal(viewedOverviewKey(data, null, read), null);
  assert.equal(viewedOverviewKey(null, "dm:1", read), null);
  assert.equal(viewedOverviewKey(data, "dm:99", read), null);
  assert.equal(viewedOverviewKey(data, "g:1", read), null);
  assert.equal(viewedOverviewKey(data, "dm:1", read), "dm:1");
});

test("roster key stays stable under reorder, rejects groups from another org and fences former peers", () => {
  const a = [{id: 2, org_id: 9}, {id: 1, org_id: 9}, {id: 3, org_id: 10}];
  const b = [{id: 1, org_id: 9}, {id: 2, org_id: 9}];
  assert.equal(chatOverviewRosterKey(9, a, [{id: 1},{id: 2}]), chatOverviewRosterKey(9, b, [{id: 2},{id: 1}]));
  assert.notEqual(chatOverviewRosterKey(9, b, [{id: 2},{id: 1}]), chatOverviewRosterKey(9, a, [{id: 2}]));
  assert.equal(chatOverviewRosterKey(null, a, [{id: 1}]), "[[],[]]");
  const projected = projectChatOverview(data, new Set([2]), new Set([2]));
  assert.deepEqual(projected, {gs: null, gss: [data.gss[1]], dms: []});
  assert.deepEqual(projectChatOverview(projected, new Set([1,2]), new Set([1,2])), projected);
  assert.deepEqual(data.gss.map(g=>g.group_id), [1,2]);
});

const ledgerEvent = ({key,summary}) => ({id: `${key}:${summary.last_id}`, threadKey:key, messageId:summary.last_id, body:summary.body});
const overviewAt = (...groups) => ({gs:null,gss:groups,dms:[]});
const update = (prior, overview, viewing = null) => advanceNotificationLedger(prior,overview,viewing,ledgerEvent);

test("notification ledger prunes on denied or departed threads without losing unaffected notifications", () => {
  const initial = update(emptyNotificationLedger(), overviewAt(group(1,18),group(2,23)));
  assert.deepEqual(initial.events.map(e=>e.id), ["g:1:18","g:2:23"]);
  assert.deepEqual(visibleInboxEvents(initial.events,overviewAt(group(2,23)),null).map(e=>e.id),["g:2:23"]);
  const retained = update(initial,overviewAt(group(2,23)));
  assert.deepEqual(retained.events.map(e=>e.id),["g:2:23"]);
  assert.deepEqual(retained.seen,{"g:2":23});
  assert.deepEqual(visibleInboxEvents(retained.events,null,null),[]);
  assert.deepEqual(update(retained,null),emptyNotificationLedger());
  const returned=update(update(retained,null),overviewAt({...group(1,18),body:"newly authorized preview"}));
  assert.deepEqual(returned.events.map(e=>e.body),["newly authorized preview"]);
});

test("notification ledger respects actual unread, viewed entries and deleted tails", () => {
  let ledger = update(emptyNotificationLedger(),overviewAt(group(1,12),group(2,9)));
  ledger = update(ledger,overviewAt(group(1,14),group(2,10)),"g:1");
  assert.deepEqual(ledger.events.map(e=>e.id),["g:2:10","g:2:9"]);
  ledger = update(ledger,overviewAt(group(1,14),group(2,9)));
  assert.deepEqual(ledger.events.map(e=>e.id),["g:2:9"]);
  ledger = update(ledger,overviewAt(group(1,14,0),group(2,9,0)));
  assert.deepEqual(ledger.events,[]);
  assert.deepEqual(update(ledger,overviewAt(group(1,14),group(2,9))).events,[]);
  assert.deepEqual(update(ledger,overviewAt(group(1,15))).events.map(e=>e.id),["g:1:15"]);
});

test("notification ledger bounds events and deduplicates by current thread rather than all historical message IDs", () => {
  let ledger=emptyNotificationLedger();
  for(let n=1;n<=1000;n++) ledger=update(ledger,overviewAt(group(1,n)));
  assert.equal(ledger.events.length,50);
  assert.deepEqual(ledger.seen,{"g:1":1000});
  assert.equal(ledger.events[0].messageId,1000);
  assert.equal(ledger.events[49].messageId,951);
  const cleared={...ledger,events:[]};
  assert.deepEqual(update(cleared,overviewAt(group(1,1000))).events,[]);
});
