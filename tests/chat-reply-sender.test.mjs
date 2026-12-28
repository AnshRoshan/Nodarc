import test from "node:test";
import assert from "node:assert/strict";
import { ChatReplySender, chatReplyRequests, admittedReplyText, replyParentId } from "../src/chatReplySender.ts";

function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function scope(target = { kind: "group", id: 3 }, viewer = "fixture", orgId = 7) {
  const abort = new AbortController();
  let live = true;
  const value = { viewer, orgId, target, signal: abort.signal, isCurrent: () => live };
  return { abort, leave: () => { live = false; }, value, source: { scope: value,
    messages: [{ id: 8, body: "parent content must never be copied", email: "fixture" }, { id: 9 }] } };
}
function fixture(t, request, ...args) {
  const s = scope(...args), calls = [];
  const sender = new ChatReplySender(s.value, (parent, text, signal) => {
    calls.push({ parent, text, signal }); return request(parent, text, signal);
  });
  t.after(() => sender.dispose());
  return { ...s, sender, calls };
}
const ok = (parent) => ({ message_id: parent + 2, reply_to: parent });

test("trim and Unicode-byte limits match normal reply; parent metadata is a positive earlier ID only", () => {
  assert.equal(admittedReplyText(" \u3000\nHello\n**world**\t "), "Hello\n**world**");
  assert.equal(admittedReplyText("😀".repeat(2000)), "😀".repeat(2000));
  assert.equal(admittedReplyText("😀".repeat(2001)), null);
  assert.equal(admittedReplyText("x\ud800"), null);
  assert.equal(admittedReplyText(" \n\t "), null);
  assert.equal(replyParentId({ id: 100, reply_to: 99 }), 99);
  for (const row of [{ id: 100 }, { id: 100, reply_to: 100 }, { id: 100, reply_to: 101 },
    { id: 100, reply_to: "99" }, { id: 100, reply_to: -1 }, { id: 100, reply_to: null }]) {
    assert.equal(replyParentId(row), null);
  }
});

test("encrypted group and DM mutation adapter fixes path, action marker, literal body and resolved DM org", async () => {
  const group = scope(), dm = scope({ kind: "dm", id: 3 }, "fixture", 8);
  const seen = [];
  const fetch = async (...args) => { seen.push(args); return ok(8); };
  await chatReplyRequests(group.value, fetch)(8, "new content only", group.abort.signal);
  await chatReplyRequests(dm.value, fetch)(8, "new DM content", dm.abort.signal);
  assert.deepEqual(seen, [
    ["/api/chat-replies/groups/3", { method: "POST", headers: { "x-cortex-reply-action": "1" },
      body: { parent_id: 8, body: "new content only" }, signal: group.abort.signal }],
    ["/api/chat-replies/dms/3", { method: "POST", headers: { "x-cortex-reply-action": "1" },
      body: { parent_id: 8, body: "new DM content", org: 8 }, signal: dm.abort.signal }],
  ]);
  assert.throws(() => chatReplyRequests(group.value, fetch)(0, "text", group.abort.signal));
  assert.throws(() => chatReplyRequests(group.value, fetch)(8, " padded ", group.abort.signal));
  // 5000 raw null characters would escape to >32 KiB when encrypted.
  assert.throws(() => chatReplyRequests(group.value, fetch)(8, "x" + "\0".repeat(5000), group.abort.signal));
  group.abort.abort();
  assert.throws(() => chatReplyRequests(group.value, fetch)(8, "text", new AbortController().signal));
  assert.equal(seen.length, 2);
});

test("explicit one-shot parent selection from exact scope + currently admitted IDs, no quote copied or repeated send", async (t) => {
  const f = fixture(t, (parent) => ok(parent));
  const foreign = scope({ kind: "dm", id: 3 });
  assert.equal(f.sender.selectParent(8, foreign.source), null);
  assert.equal(f.sender.selectParent(80, f.source), null);
  assert.equal(f.sender.selectParent(8, { scope: f.value, messages: [{ id: 8 }, { id: 8 }] }), null);
  assert.equal(f.calls.length, 0);
  const old = f.sender.selectParent(8, f.source);
  const selected = f.sender.selectParent(8, f.source);
  assert.notEqual(old, selected);
  assert.equal(Object.isFrozen(selected), true);
  assert.deepEqual(await f.sender.send(old, "old draft", f.source), { state: "not-sent", reason: "stale" });
  // Invalid body does not consume selection; user can correct it.
  assert.deepEqual(await f.sender.send(selected, "  ", f.source), { state: "not-sent", reason: "invalid" });
  const sent = await f.sender.send(selected, "  new message only  ", f.source);
  assert.equal(sent.state, "sent");
  assert.equal(sent.message_id, 10);
  assert.equal(sent.reply_to, 8);
  assert.equal(sent.isCurrent(), true);
  assert.deepEqual(f.calls.map(({ parent, text }) => [parent, text]), [[8, "new message only"]]);
  assert.deepEqual(await f.sender.send(selected, "duplicate", f.source), { state: "not-sent", reason: "stale" });
  f.sender.selectParent(9, f.source);
  assert.equal(sent.isCurrent(), false);
});

test("deleted parent or changed source before send is locally refused and consumes selection, no stale old quote", async (t) => {
  const f = fixture(t, (parent) => ok(parent));
  const selected = f.sender.selectParent(8, f.source);
  assert.deepEqual(await f.sender.send(selected, "not sent", { scope: f.value, messages: [{ id: 9 }] }),
    { state: "not-sent", reason: "parent-unavailable" });
  assert.equal(f.calls.length, 0);
  const fresh = f.sender.selectParent(8, f.source);
  assert.equal(f.sender.selectParent(500, f.source), null);
  assert.deepEqual(await f.sender.send(fresh, "not sent", f.source), { state: "not-sent", reason: "stale" });
  assert.equal(f.calls.length, 0);
});

test("duplicate clicks while mutation pending do not issue another request; exact confirmed ACK only", async (t) => {
  const slow = deferred(), f = fixture(t, () => slow.promise);
  const selected = f.sender.selectParent(8, f.source);
  const pending = f.sender.send(selected, "explicit content", f.source);
  assert.deepEqual(await f.sender.send(selected, "double click", f.source), { state: "not-sent", reason: "busy" });
  assert.equal(f.sender.selectParent(9, f.source), null);
  slow.resolve(ok(8));
  assert.equal((await pending).state, "sent");
  assert.equal(f.calls.length, 1);
});

test("malformed success, network or unknown server error are uncertain; sender locks rather than retry/fallback", async (t) => {
  for (const response of [null, { message_id: 10, reply_to: 9 }, { message_id: 8, reply_to: 8 },
    { message_id: 10, reply_to: 8, body: "unexpected" }, undefined]) {
    const f = fixture(t, () => {
      if (response === undefined) throw Object.assign(new Error("private diagnostic"), { status: 500 });
      return response;
    });
    const selected = f.sender.selectParent(8, f.source);
    const result = await f.sender.send(selected, "might be sent", f.source);
    assert.equal(result.state, "uncertain");
    assert.match(result.message, /Refresh the original conversation/);
    assert.doesNotMatch(result.message, /private diagnostic/);
    assert.equal(f.sender.selectParent(8, f.source), null);
    assert.deepEqual(await f.sender.send(selected, "do not retry", f.source), { state: "not-sent", reason: "stale" });
    assert.equal(f.calls.length, 1);
  }
});

test("server definitive denial no child: deleted/foreign parent uniform, revoked auth permanently closes instance", async (t) => {
  for (const [status, reason] of [[400, "invalid"], [413, "invalid"], [404, "parent-unavailable"],
    [401, "access-denied"], [403, "access-denied"]]) {
    const f = fixture(t, () => { throw Object.assign(new Error("private parent or account"), { status }); });
    const selected = f.sender.selectParent(8, f.source);
    assert.deepEqual(await f.sender.send(selected, "attempt", f.source), { state: "not-sent", reason });
    assert.equal(f.calls.length, 1);
    assert.deepEqual(await f.sender.send(selected, "retry", f.source), { state: "not-sent", reason: "stale" });
    if (reason === "access-denied") assert.equal(f.sender.selectParent(8, f.source), null);
  }
});

test("scope abort/cancel after dispatch is uncertain, ignores late commit ACK and cannot send again; prior success guard invalid on switch", async (t) => {
  const slow = deferred(), old = fixture(t, () => slow.promise);
  const selected = old.sender.selectParent(8, old.source);
  const pending = old.sender.send(selected, "might commit", old.source);
  old.abort.abort();
  const result = await pending;
  assert.equal(result.state, "uncertain");
  assert.equal(old.calls[0].signal.aborted, true);
  slow.resolve(ok(8));
  assert.equal(old.sender.selectParent(8, old.source), null);

  const current = fixture(t, (parent) => ok(parent), { kind: "dm", id: 3 });
  const newToken = current.sender.selectParent(8, current.source);
  const sent = await current.sender.send(newToken, "new scope", current.source);
  assert.equal(sent.state, "sent");
  assert.equal(sent.isCurrent(), true);
  current.leave();
  assert.equal(sent.isCurrent(), false);
  assert.equal(current.sender.selectParent(8, current.source), null);

  const delayed = deferred(), cancelled = fixture(t, () => delayed.promise);
  const token = cancelled.sender.selectParent(9, cancelled.source);
  const attempt = cancelled.sender.send(token, "ambiguous cancel", cancelled.source);
  cancelled.sender.cancel();
  assert.equal((await attempt).state, "uncertain");
  assert.equal(cancelled.calls[0].signal.aborted, true);
  assert.equal(cancelled.sender.selectParent(9, cancelled.source), null);
  delayed.resolve(ok(9));
});
