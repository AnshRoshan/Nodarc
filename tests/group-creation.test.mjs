import test from "node:test";
import assert from "node:assert/strict";
import {createForVisit, inspectCreatedGroup, sameCreationOrg, matchesCreated} from "../src/groupCreationClient.ts";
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
  const ownerOrg={org:{id:5},members:[],isOwner:true};
  assert.ok(sameCreationOrg(root,ownerOrg));
  assert.equal(sameCreationOrg(root,{...ownerOrg,isOwner:false}),false);
  assert.equal(sameCreationOrg(root,{org:{id:5},members:[]}),false);
  assert.equal((await attempt(root,{me:async()=>({...me,role:"root"}),org:async()=>ownerOrg},async()=>({group}))).kind,"ack");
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

const peer={id:8,email:"peer@example.invalid",role:"admin"};
const sameRoster={...org,members:[me,peer],groups:[group]};
test("a changed account in the same roster before dispatch sends no creation request",async()=>{
  let reads=0,writes=0;
  const result=await attempt(scope,{me:async()=>++reads===1?me:peer,org:async()=>sameRoster},async()=>{writes++;return{group}});
  assert.equal(result.kind,"stale");assert.equal(writes,0);
});
test("acknowledged group needs live current identity before and after the list refresh",async()=>{
  const signal=new AbortController().signal;
  let reads=0,refreshes=0;
  const refresh=async()=>{refreshes++;return sameRoster};
  assert.equal((await inspectCreatedGroup(scope,group,signal,async()=>peer,refresh)).kind,"stale");
  assert.equal(refreshes,0);
  assert.equal((await inspectCreatedGroup(scope,group,signal,async()=>++reads===1?me:peer,refresh)).kind,"stale");
  assert.equal(refreshes,1);
  const verified=await inspectCreatedGroup(scope,group,signal,async()=>me,refresh);
  assert.deepEqual(verified,{kind:"confirmed",group,org:sameRoster});
  assert.equal((await inspectCreatedGroup(scope,null,signal,async()=>me,refresh)).kind,"refreshed");
});
test("root acknowledgment must retain exact creator in current owner view; never infer from name",async()=>{
  const root={...scope,actorId:null,role:"root"}, actor={...me,role:"root"};
  const data={org:{id:5},members:[],groups:[group],isOwner:true};
  const signal=new AbortController().signal;
  for(const row of [{...group,id:9},{...group,created_by:99},{...group,name:"Renamed"},{...group,scope:"personal"}])
    assert.equal((await inspectCreatedGroup(root,group,signal,async()=>actor,async()=>({...data,groups:[row]}))).kind,"missing");
  assert.equal((await inspectCreatedGroup(root,group,signal,async()=>actor,async()=>({...data,isOwner:false}))).kind,"stale");
  assert.equal(matchesCreated(root,"Planning","group",{...group,created_by:0}),false);
  assert.equal(matchesCreated(root,"Planning","group",{...group,created_by:undefined}),false);
  assert.equal((await inspectCreatedGroup(root,group,signal,async()=>actor,async()=>data)).kind,"confirmed");
});
test("read-only inspection does not publish late proof or invent a confirmed result after failure",async()=>{
  const controller=new AbortController();
  assert.equal((await inspectCreatedGroup(scope,group,controller.signal,async()=>me,async()=>{controller.abort();return sameRoster})).kind,"stale");
  const signal=new AbortController().signal;
  assert.equal((await inspectCreatedGroup(scope,group,signal,async()=>me,async()=>{throw Error("unavailable")})).kind,"unavailable");
  assert.equal((await inspectCreatedGroup(scope,group,signal,async()=>me,async()=>null)).kind,"unavailable");
});
