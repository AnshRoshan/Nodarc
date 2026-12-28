import test from "node:test";
import assert from "node:assert/strict";
import { admittedSearchTerm, ChatSearchController, chatSearchRequests, CHAT_SEARCH_PAGE_SIZE } from "../src/chatSearchController.ts";

const hit = (id, extra = {}) => ({ id, author: "Member", created_at: 10, edited_at: null,
  excerpt: "release plan", excerpt_before: true, excerpt_after: false, ...extra });
const page = (results, searched_messages = results.length, next = null) =>
  ({ results, searched_messages, next_before_id: next, has_more: next !== null });
const ids = (state) => state.results.map((r) => r.id);
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function fixture(t, reply, target = { kind: "group", id: 3 }, orgId = 7, viewer = "fixture") {
  const abort = new AbortController(), calls = [], views = [];
  let active = true;
  const scope = { viewer, orgId, target, signal: abort.signal, isCurrent: () => active };
  const controller = new ChatSearchController(scope, (query, before, limit, signal) => {
    calls.push({ query, before, limit, signal });
    return reply(query, before, limit, signal);
  }, (v) => views.push(v));
  t.after(() => controller.dispose());
  return { controller, calls, views, scope, abort, leave: () => { active = false; } };
}

test("literal term admission counts Unicode scalars, rejects controls before trim and never case-folds or normalizes", () => {
  assert.equal(admittedSearchTerm("  Release %_ [Plan]  "), "Release %_ [Plan]");
  assert.equal(admittedSearchTerm("\u3000İ Σ\u00a0"), "İ Σ");
  assert.equal(admittedSearchTerm("e\u0301"), "e\u0301");
  assert.equal(admittedSearchTerm("😀".repeat(128)), "😀".repeat(128));
  for (const value of ["", " \u3000 ", "\nterm", "term\t", "a\u0085b", "a\u007fb", "a\ud800", "😀".repeat(129)]) {
    assert.equal(admittedSearchTerm(value), null);
  }
});

test("read-only search POST uses encrypted adapter, body-only query, marker and exact group/DM org", async () => {
  const signal = new AbortController().signal, calls = [];
  const fetch = async (...args) => { calls.push(args); return page([]); };
  const scope = { viewer: "fixture", target: { kind: "group", id: 3 }, orgId: 7, signal, isCurrent: () => true };
  await chatSearchRequests(scope, fetch)("sensitive fixture term", null, 20, signal);
  await chatSearchRequests({ ...scope, target: { kind: "dm", id: 4 }, orgId: 8 }, fetch)("same term", 101, 20, signal);
  assert.deepEqual(calls, [
    ["/api/chat-search/groups/3", { method: "POST", headers: { "x-cortex-chat-search": "1" }, body: { query: "sensitive fixture term", limit: 20 }, signal }],
    ["/api/chat-search/dms/4", { method: "POST", headers: { "x-cortex-chat-search": "1" }, body: { query: "same term", limit: 20, before_id: 101, org: 8 }, signal }],
  ]);
  assert.throws(() => chatSearchRequests(scope, fetch)("x", 0, 20, signal));
  assert.throws(() => chatSearchRequests(scope, fetch)("x", null, 51, signal));
  assert.throws(() => chatSearchRequests(scope, fetch)("x\n", null, 20, signal));
  assert.throws(() => chatSearchRequests({ ...scope, orgId: 0 }, fetch));
});

test("empty window may have older candidates; exact same trimmed query and examined-row cursor even when no hit or boundary deleted", async (t) => {
  const pages = [page([], 300, 901), page([hit(850)], 300, 601), page([hit(500), hit(499)], 100)];
  const h = fixture(t, () => pages.shift());
  const c = h.controller;
  assert.equal(h.calls.length, 0);
  assert.equal(await c.continueOlder(), false);
  assert.equal(await c.submit("  release plan "), true);
  assert.deepEqual(ids(c.current), []);
  assert.equal(c.current.hasMore, true);
  assert.match(c.current.message, /Older messages may still/);
  assert.equal(c.current.nextBeforeId, 901);
  assert.equal(c.current.searchedMessages, 300);
  await c.continueOlder();
  assert.deepEqual(ids(c.current), [850]);
  // 601 denotes last examined old candidate, not hit 850; it need not exist.
  assert.equal(c.current.nextBeforeId, 601);
  await c.continueOlder();
  assert.deepEqual(ids(c.current), [850, 500, 499]);
  assert.equal(c.current.searchedMessages, 700);
  assert.equal(c.current.hasMore, false);
  assert.equal(c.current.nextBeforeId, null);
  assert.equal(await c.continueOlder(), false);
  assert.deepEqual(h.calls.map(({ query, before, limit }) => [query, before, limit]),
    [["release plan", null, CHAT_SEARCH_PAGE_SIZE], ["release plan", 901, CHAT_SEARCH_PAGE_SIZE], ["release plan", 601, CHAT_SEARCH_PAGE_SIZE]]);
});

test("hit-cap continuation advances before last examined hit; newer messages only on explicit re-run", async (t) => {
  const initial = Array.from({ length: 20 }, (_, i) => hit(100 - i));
  let newest = false;
  const h = fixture(t, (_q, before) => before === null ?
    (newest ? page([hit(150)]) : page(initial, 25, 81)) : page([hit(80)], 3));
  const c = h.controller;
  await c.submit("release plan");
  assert.equal(c.current.nextBeforeId, 81);
  newest = true;
  await c.continueOlder();
  assert.deepEqual(ids(c.current), [...initial.map((r) => r.id), 80]);
  assert.equal(h.calls.length, 2);
  await c.submit("release plan");
  assert.deepEqual(ids(c.current), [150]);
  assert.equal(c.current.searchedMessages, 1);
  assert.equal(h.calls[2].before, null);
});

test("new query and same-term new incarnation fence old page/duplicate clicks; neither stale responses nor invalid terms retain results", async (t) => {
  const older = deferred(), slow = deferred();
  let n = 0;
  const h = fixture(t, (_q, before) => before !== null ? older.promise :
    (++n === 1 ? page([hit(100)], 300, 99) : n === 2 ? slow.promise : page([hit(200)])));
  const c = h.controller;
  await c.submit("alpha");
  const pending = c.continueOlder();
  assert.equal(await c.continueOlder(), false);
  const second = c.submit("beta");
  assert.equal(h.calls[1].signal.aborted, true);
  assert.deepEqual(c.current.results, []);
  await c.submit("beta");
  assert.equal(h.calls[2].signal.aborted, true);
  older.resolve(page([hit(98)]));
  slow.resolve(page([hit(199)]));
  assert.equal(await pending, false);
  assert.equal(await second, false);
  assert.equal(c.current.query, "beta");
  assert.deepEqual(ids(c.current), [200]);
  await c.submit(" ");
  assert.equal(c.current.status, "invalid");
  assert.equal(c.current.query, null);
  assert.deepEqual(c.current.results, []);
});

test("group/DM and A→B→A scopes separately fence late responses and clear sensitive query/results on switch or access denial", async (t) => {
  const pending = deferred();
  const old = fixture(t, () => pending.promise);
  const work = old.controller.submit("old term");
  old.abort.abort();
  const dm = fixture(t, () => page([hit(10, { excerpt: "dm fixture" })]), { kind: "dm", id: 3 }, 8);
  const again = fixture(t, () => page([hit(10, { excerpt: "new group visit" })]));
  await dm.controller.submit("new term");
  await again.controller.submit("new term");
  pending.resolve(page([hit(10, { excerpt: "stale old visit" })]));
  assert.equal(await work, false);
  assert.equal(old.calls[0].signal.aborted, true);
  assert.equal(old.controller.current.query, null);
  assert.deepEqual(old.controller.current.results, []);
  assert.equal(dm.controller.current.results[0].excerpt, "dm fixture");
  assert.equal(again.controller.current.results[0].excerpt, "new group visit");
  dm.leave();
  assert.equal(dm.controller.current.status, "closed");
  assert.equal(dm.controller.current.query, null);
  assert.deepEqual(dm.controller.current.results, []);
  assert.equal(await dm.controller.continueOlder(), false);

  let revoked = false;
  const denied = fixture(t, () => {
    if (revoked) throw Object.assign(new Error("sensitive diagnostic"), { status: 403 });
    return page([hit(10)], 300, 9);
  });
  await denied.controller.submit("secret");
  revoked = true;
  await denied.controller.continueOlder();
  assert.equal(denied.controller.current.status, "unavailable");
  assert.equal(denied.controller.current.query, null);
  assert.deepEqual(denied.controller.current.results, []);
  assert.doesNotMatch(denied.controller.current.message, /sensitive/);
  assert.equal(await denied.controller.submit("secret"), false);
});

test("malformed pages preserve prior admitted candidate cursor and results; explicit older retry uses same bound", async (t) => {
  const malformed = [
    page([hit(99)], 1), // before=99 exclusive
    page([hit(98), hit(98)], 2),
    page([hit(80), hit(81)], 2),
    page([hit(90)], 300, 95), // cursor newer than last hit
    page([hit(90)], 300, 99), // no cursor progress
    page([], 299, 20), // neither scan nor hit cap
    page([hit(90, { excerpt_before: "yes" })], 1),
    page([hit(90, { excerpt: "x".repeat(513) })], 1),
  ];
  const replies = [page([hit(100)], 300, 99), ...malformed, page([hit(98)], 1)];
  const h = fixture(t, () => replies.shift());
  const c = h.controller;
  await c.submit("release");
  for (let i = 0; i < malformed.length; i++) {
    assert.equal(await c.continueOlder(), false);
    assert.equal(c.current.status, "error");
    assert.equal(c.current.nextBeforeId, 99);
    assert.equal(c.current.searchedMessages, 300);
    assert.deepEqual(ids(c.current), [100]);
    assert.equal(c.current.canContinue, true);
  }
  assert.equal(await c.continueOlder(), true);
  assert.deepEqual(ids(c.current), [100, 98]);
  assert.equal(c.current.searchedMessages, 301);
  assert.ok(h.calls.slice(1).every((r) => r.before === 99 && r.query === "release"));
});

test("excerpt remains literal plain text, no raw metadata; explicit clear cancels request and erases query", async (t) => {
  const slow = deferred();
  const markup = "<script>fixture</script> **literal**";
  let n = 0;
  const h = fixture(t, () => ++n === 1 ? page([hit(1, { excerpt: markup, email: "not for search", body: "not excerpt" })]) : slow.promise);
  const c = h.controller;
  await c.submit("fixture");
  const result = c.current.results[0];
  assert.equal(result.excerpt, markup);
  assert.equal("email" in result, false);
  assert.equal("body" in result, false);
  result.excerpt = "consumer mutation";
  assert.equal(c.current.results[0].excerpt, markup);
  const pending = c.submit("another");
  c.clear();
  slow.resolve(page([hit(2)]));
  assert.equal(await pending, false);
  assert.equal(c.current.status, "idle");
  assert.equal(c.current.query, null);
  assert.deepEqual(c.current.results, []);
  assert.equal(h.calls[1].signal.aborted, true);
});
