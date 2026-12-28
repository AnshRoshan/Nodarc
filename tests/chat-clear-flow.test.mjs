import assert from "node:assert/strict";
import test from "node:test";
import { createConversationClearGuard } from "../src/chatMessageDelivery.ts";

test("a late or lost clear acknowledgement cannot erase messages that arrived afterward without a new confirmation", async () => {
  const clear = createConversationClearGuard();
  const messages = ["original synthetic message"];
  let calls = 0, reject;
  // Model a destructive request that executed, with its response still pending.
  const write = () => {
    calls++;
    messages.length = 0;
    return new Promise((_, fail) => { reject = fail; });
  };
  const freshWrite = async () => { calls++; messages.length = 0; };

  assert.equal(clear.confirm(write), null);
  assert.equal(clear.requestConfirmation(), true);
  const first = clear.confirm(write);
  clear.cancelConfirmation(); // ConfirmModal closes synchronously after submit.
  messages.push("new synthetic message");
  assert.equal(clear.requestConfirmation(), false);
  assert.equal(clear.confirm(freshWrite), null);
  reject(new Error("response was lost"));
  assert.equal(await first, "unconfirmed");
  assert.equal(clear.requestConfirmation(), false);
  assert.equal(clear.confirm(freshWrite), null);
  assert.equal(await clear.refresh(async () => false), false);
  assert.equal(clear.requestConfirmation(), false);
  assert.equal(clear.confirm(freshWrite), null);
  assert.deepEqual(messages, ["new synthetic message"]);
  assert.equal(calls, 1);

  assert.equal(await clear.refresh(async () => messages.length === 1), true);
  assert.equal(clear.confirm(freshWrite), null); // Review isn't permission.
  assert.equal(clear.requestConfirmation(), true);
  assert.equal(clear.requestConfirmation(), false);
  clear.cancelConfirmation();
  assert.equal(clear.confirm(freshWrite), null);
  assert.equal(calls, 1);
  assert.equal(clear.requestConfirmation(), true);
  assert.equal(await clear.confirm(freshWrite), "sent");
  assert.equal(calls, 2);
  assert.deepEqual(messages, []);
  assert.equal(clear.confirm(freshWrite), null);
});

test("a new conversation visit never inherits a pending confirmation or a late clear result", async () => {
  const prior = createConversationClearGuard();
  assert.equal(prior.requestConfirmation(), true);
  let confirm;
  const pending = prior.confirm(() => new Promise(resolve => { confirm = resolve; }));
  const current = createConversationClearGuard();
  let currentWrites = 0;
  const write = async () => { currentWrites++; };
  confirm();
  assert.equal(await pending, "sent");
  assert.equal(current.confirm(write), null);
  assert.equal(currentWrites, 0);
  assert.equal(current.requestConfirmation(), true);
  assert.equal(await current.confirm(write), "sent");
  assert.equal(currentWrites, 1);
});

test("whole-conversation clear response requires a positive ACK and preserves non-2xx HTTP status", async () => {
  const { acceptConversationClearResponse } = await import("../src/chatMessageDelivery.ts");
  await acceptConversationClearResponse(Response.json({ok: true}));
  for (const value of [{ok:false}, {ok: "true"}, {message_id: 4}, {}, null, []]) {
    await assert.rejects(acceptConversationClearResponse(Response.json(value)));
  }
  await assert.rejects(acceptConversationClearResponse(new Response("malformed JSON", {status: 200})));
  await assert.rejects(acceptConversationClearResponse(new Response(null, {status: 204})));
  for (const status of [400, 401, 403, 404, 413, 500, 503]) {
    // Even a forged-looking positive ACK on a refusal cannot become success;
    // status is retained regardless of whether the refusal body is JSON.
    for (const body of [JSON.stringify({ok:true}), "not JSON"]) {
      await assert.rejects(acceptConversationClearResponse(new Response(body, {status})),
        error => error.status === status);
    }
  }
});

test("malformed success stays locked; 401 is distinguished from a refused action requiring scoped review", async () => {
  const { acceptConversationClearResponse } = await import("../src/chatMessageDelivery.ts");
  for (const status of [200, 403, 404, 503]) {
    const clear = createConversationClearGuard();
    let writes = 0, reads = 0;
    assert.equal(clear.requestConfirmation(), true);
    const write = () => {
      writes++;
      return acceptConversationClearResponse(new Response("{}", {status}));
    };
    assert.equal(await clear.confirm(write), status === 403 || status === 404 ? "refused" : "unconfirmed");
    assert.equal(clear.requestConfirmation(), false);
    assert.equal(clear.confirm(write), null);
    assert.equal(await clear.refresh(async () => { reads++; return false; }), false);
    assert.equal(clear.requestConfirmation(), false);
    assert.equal(await clear.refresh(async () => { reads++; return true; }), true);
    assert.equal(clear.confirm(write), null);
    assert.deepEqual([writes, reads], [1, 2]);
  }
  const revoked = createConversationClearGuard();
  assert.equal(revoked.requestConfirmation(), true);
  await assert.rejects(revoked.confirm(() => acceptConversationClearResponse(new Response("{}", {status:401}))),
    error => error.status === 401);
});
