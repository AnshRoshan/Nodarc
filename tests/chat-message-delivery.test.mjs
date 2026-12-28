import assert from "node:assert/strict";
import test from "node:test";
import { createMessageDeliveryGuard, requireMessageAcknowledgment, requirePollAcknowledgment } from "../src/chatMessageDelivery.ts";

test("only a positive acknowledgment completes a message", () => {
  requireMessageAcknowledgment({ok: true});
  for (const malformed of [undefined, null, {}, [], "", {ok: "true"}, {ok: false}])
    assert.throws(() => requireMessageAcknowledgment(malformed));
});

test("a lost or malformed acknowledgment locks posts; only a confirmed fresh read unlocks", async () => {
  for (const failure of [new Error("disconnected"), {status: 502}, new Error("malformed")]) {
    const guard = createMessageDeliveryGuard();
    let writes = 0, reads = 0;
    const send = async () => { writes++; throw failure; };
    assert.equal(await guard.post(send), "unconfirmed");
    assert.equal(await guard.post(send), "blocked");
    assert.equal(await guard.refresh(async () => { reads++; throw new Error("offline"); }), false);
    assert.equal(await guard.post(send), "blocked");
    assert.equal(await guard.refresh(async () => { reads++; return false; }), false);
    assert.equal(await guard.refresh(async () => { reads++; return true; }), true);
    assert.equal(writes, 1);
    assert.equal(reads, 3);
    assert.equal(await guard.post(async () => { writes++; }), "sent");
    assert.equal(writes, 2);
  }
});

test("repeat submit and simultaneous refresh never duplicate or unlock pending operations", async () => {
  const guard = createMessageDeliveryGuard();
  let rejectPost, finishRead, writes = 0, reads = 0;
  const operation = guard.post(() => { writes++; return new Promise((_, reject) => { rejectPost = reject; }); });
  assert.equal(await guard.post(async () => { writes++; }), "blocked");
  assert.equal(await guard.refresh(async () => { reads++; return true; }), false);
  rejectPost(new Error("connection lost"));
  assert.equal(await operation, "unconfirmed");
  const checking = guard.refresh(() => { reads++; return new Promise(resolve => { finishRead = resolve; }); });
  assert.equal(await guard.refresh(async () => { reads++; return true; }), false);
  assert.equal(await guard.post(async () => { writes++; }), "blocked");
  finishRead(true);
  assert.equal(await checking, true);
  assert.deepEqual([writes, reads, guard.phase], [1, 1, "ready"]);
});

test("known validation and authorization errors reach the caller unchanged", async () => {
  for (const status of [400, 401, 403, 404, 413]) {
    const guard = createMessageDeliveryGuard(), error = Object.assign(new Error(), {status});
    await assert.rejects(guard.post(async () => { throw error; }), e => e === error);
    assert.equal(guard.phase, "ready");
  }
});

test("uncertain operations do not lock or unlock another conversation visit", async () => {
  const left = createMessageDeliveryGuard(), current = createMessageDeliveryGuard();
  assert.equal(await left.post(async () => { throw new Error("lost"); }), "unconfirmed");
  assert.equal(await current.post(async () => {}), "sent");
  assert.equal(left.phase, "unconfirmed");
});


test("poll creation unlocks only on a positive safe row id, not generic success or malformed JSON", async () => {
  for (const response of [null, {}, {ok: true}, {message_id: 0}, {message_id: -1}, {message_id: 1.5},
      {message_id: "1"}, {message_id: true}, {message_id: Number.MAX_SAFE_INTEGER + 1}]) {
    const guard = createMessageDeliveryGuard();
    let writes = 0;
    const post = async () => { writes++; requirePollAcknowledgment(response); };
    assert.equal(await guard.post(post), "unconfirmed");
    assert.equal(await guard.post(post), "blocked");
    assert.equal(await guard.refresh(async () => false), false);
    assert.equal(await guard.post(post), "blocked");
    assert.equal(await guard.refresh(async () => true), true);
    assert.equal(writes, 1);
  }
  assert.deepEqual(requirePollAcknowledgment({message_id: 28}), {message_id: 28});
});
