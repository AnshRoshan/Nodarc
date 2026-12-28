import assert from "node:assert/strict";
import test from "node:test";
import { acceptMessageDeleteResponse, createMessageDeliveryGuard, discardHistoryAfterFreshRead, requireMessageAcknowledgment } from "../src/chatMessageDelivery.ts";

test("single-message deletion requires a positive JSON acknowledgment and retains refusal status", async () => {
  await acceptMessageDeleteResponse(Response.json({ok:true}));
  for (const response of [
    Response.json({}), Response.json({ok:false}), Response.json({ok:"true"}),
    Response.json(null), new Response("bad JSON"), new Response(null,{status:204}),
  ]) await assert.rejects(acceptMessageDeleteResponse(response));
  for (const status of [400,401,403,404,413,503])
    await assert.rejects(acceptMessageDeleteResponse(Response.json({ok:true},{status})),
      error=>error.status===status);
});

test("malformed edit and delete receipts cannot unlock a subsequent mutation", async () => {
  for (const write of [
    async()=>requireMessageAcknowledgment({}),
    async()=>acceptMessageDeleteResponse(Response.json({})),
  ]) {
    const guard=createMessageDeliveryGuard([400,401,413]);
    let attempts=0;
    assert.equal(await guard.post(async()=>{attempts++; await write();}),"unconfirmed");
    assert.equal(await guard.post(async()=>{attempts++;}),"blocked");
    assert.equal(await guard.refresh(async()=>false),false);
    assert.equal(await guard.post(async()=>{attempts++;}),"blocked");
    assert.equal(await guard.refresh(async()=>true),true);
    assert.equal(attempts,1);
    assert.equal(await guard.post(async()=>{attempts++;}),"sent");
    assert.equal(attempts,2);
  }
});

test("message-scoped 403/404 require current conversation review; 401 remains a typed rejection", async () => {
  for (const status of [403,404]) {
    const guard=createMessageDeliveryGuard([400,401,413]);
    assert.equal(await guard.post(()=>acceptMessageDeleteResponse(Response.json({}, {status}))),"unconfirmed");
    assert.equal(await guard.refresh(async()=>true),true);
  }
  const guard=createMessageDeliveryGuard([400,401,413]);
  await assert.rejects(guard.post(()=>acceptMessageDeleteResponse(Response.json({}, {status:401}))),
    error=>error.status===401);
});

test("a new conversation visit never inherits a pending edit or delete", async () => {
  const left=createMessageDeliveryGuard([400,401,413]), current=createMessageDeliveryGuard([400,401,413]);
  let complete;
  const pending=left.post(()=>new Promise(resolve=>{complete=resolve;}));
  assert.equal(await left.post(async()=>{}),"blocked");
  assert.equal(await current.post(async()=>{}),"sent");
  complete();
  assert.equal(await pending,"sent");
  assert.equal(current.phase,"ready");
});

test("failed or departed reviews never discard previously loaded history", async () => {
  let cleared = 0;
  const discard = () => { cleared++; };
  assert.equal(await discardHistoryAfterFreshRead(async () => false, () => true, discard), false);
  await assert.rejects(discardHistoryAfterFreshRead(async () => { throw new Error("offline"); }, () => true, discard));
  assert.equal(cleared, 0);
  assert.equal(await discardHistoryAfterFreshRead(async () => true, () => false, discard), false);
  assert.equal(cleared, 0);
  let resolve;
  const review = discardHistoryAfterFreshRead(() => new Promise(r => { resolve = r; }), () => true, discard);
  assert.equal(cleared, 0);
  resolve(true);
  assert.equal(await review, true);
  assert.equal(cleared, 1);
});
