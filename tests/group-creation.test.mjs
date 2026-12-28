import test from "node:test";
import assert from "node:assert/strict";
import {createForVisit, sameCreationOrg, matchesCreated} from "../src/groupCreationClient.ts";
const scope = {orgId: 5, actorId: 7, email: "admin@example.invalid", role: "admin"};
const me = {id: 7, email: scope.email, role: "admin"};
const org = {org: {id: 5}, members: [me]};
const group = {id: 31, org_id: 5, created_by: 7, name: "Planning", scope: "group"};
const fresh = {me: async () => me, org: async () => org};
const attempt = (s, reads, send, sig = new AbortController().signal) => createForVisit(s, "Planning", "group", sig, reads, send);
test("submits one scoped name and accepts matching server-created ID",async () => {
  const sig = new AbortController().signal;
  const calls = [];
  const out = await attempt(scope, fresh, async (...args) => {calls.push(args);return {group}}, sig);
  assert.deepEqual(calls, [["Planning",5,"group",sig]]); assert.deepEqual(out,{kind:"ack",group});
});
test("refuses switched account, role, roster or organization and keeps drafts off the wire",async () => {
  for (const [actor, data] of [[null,org],[{...me,email:"changed@example.invalid"},org],[{...me,role:"user"},org],
    [me,{...org,members:[]}],[me,{...org,members:[{...me,id:8}]}],[me,{...org,org:{id:12}}]]) {
    let count=0;
    const out=await attempt(scope,{me:async()=>actor,org:async()=>data},async()=>{count++;return {group}});
    assert.equal(out.kind,"stale");assert.equal(count,0);
  }
});
test("root browsing an organization need not be listed in its member roster",async () => {
  const root={...scope,actorId:null,role:"root"};
  assert.ok(sameCreationOrg(root,{org:{id:5},members:[]}));
  assert.equal((await attempt(root,{...fresh,me:async()=>({...me,role:"root"})},async()=>({group}))).kind,"ack");
});
test("failed or invalid acknowledgment is uncertain and does not replay the mutation",async () => {
  for(const g of [null,{}, {...group,id:0},{...group,org_id:6},{...group,name:"Different"},{...group,scope:"org"},{...group,created_by:88}]) {
    let calls=0;
    const out=await attempt(scope,fresh,async()=>{calls++;if(g===null)throw Error("offline");return {group:g}});
    assert.equal(out.kind,"unknown");assert.equal(calls,1);
  }
  assert.equal(matchesCreated(scope,"Planning","personal",group),false);
});
test("unreadable preflight is retryable without any mutation",async () => {
  let calls=0;
  const out=await attempt(scope,{...fresh,org:async()=>{throw Error("offline")}},async()=>{calls++});
  assert.equal(out.kind,"unavailable");assert.equal(calls,0);
});
test("closing while checking access never sends the POST; closing after dispatch ignores its receipt",async () => {
  for (const where of ["check", "post"]) {
    const a=new AbortController(); let calls=0;
    const out=await attempt(scope,{...fresh,me:async()=>{if(where==="check")a.abort();return me}},async()=>{calls++;a.abort();return {group}},a.signal);
    assert.equal(out.kind,"stale");assert.equal(calls,where==="post"?1:0);
  }
});
