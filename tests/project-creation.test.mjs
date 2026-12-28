import test from "node:test";
import assert from "node:assert/strict";
import { confirmedProject, createProjectForVisit, matchesProjectAck, sameProjectScope } from "../src/projectCreationClient.ts";
const group={id:5,org_id:2,name:"Current group",scope:"group",created_by:4};
const me={email:"fixture-user",role:"user",name:"Fixture",mfa:false};
const member={...me,id:4};
const scope={orgId:2,actorId:4,email:me.email,role:me.role,group:{...group}};
const project={id:10,group_id:5,name:"Plan",slug:"plan-2",created_by:4};
const org={org:{id:2,name:"Fixture",slug:"fixture"},groups:[group],members:[member],workspaces:[],isOwner:false};

function fixture() {
  const abort=new AbortController(), calls=[];
  let identity={...me}, data=structuredClone(org), response={workspace:project}, onRead, onCreate;
  const reads={ me: async signal=>{assert.equal(signal,abort.signal);return identity},
    org:async(id,signal)=>{assert.equal(id,2);assert.equal(signal,abort.signal);if(onRead) await onRead();return data} };
  const create=async(id,name,signal)=>{assert.equal(signal,abort.signal);calls.push([id,name]);if(onCreate) await onCreate();return response};
  return {abort,calls,changeMe:x=>identity=x, changeOrg:x=>data=x, changeAck:x=>response=x,
    beforeRead:x=>onRead=x,beforeCreate:x=>onCreate=x, run:(s=scope)=>createProjectForVisit(s,"Plan",abort.signal,reads,create)};
}

test("one project request is scoped to the confirmed current group and actor",async()=>{
  const f=fixture();assert.deepEqual(await f.run(),{kind:"ack",workspace:project});
  assert.deepEqual(f.calls,[[5,"Plan"]]);
  assert.equal(confirmedProject(scope,project,{...org,workspaces:[project]}),true);
});
test("a switched account, role, organization, group label, visibility or owner cannot initiate creation",async()=>{
  for(const identity of [null,{...me,email:"another"},{...me,role:"admin"}]) {
    const f=fixture();f.changeMe(identity);assert.deepEqual(await f.run(),{kind:"stale"});assert.deepEqual(f.calls,[]);
  }
  for(const g of [null,{...group,id:9},{...group,name:"Renamed"},{...group,org_id:3},{...group,scope:"org"},{...group,created_by:8}]) {
    const f=fixture();f.changeOrg({...org,groups:g?[g]:[]});assert.deepEqual(await f.run(),{kind:"stale"});assert.deepEqual(f.calls,[]);
  }
  for(const change of [{org:{id:3}},{members:[]},{members:[{...member,id:8}]},{members:[{...member,role:"admin"}]}]) {
    const f=fixture();f.changeOrg({...org,...change});assert.deepEqual(await f.run(),{kind:"stale"});assert.deepEqual(f.calls,[]);
  }
});
test("instance owner needs an owner org view, not an ordinary roster row or arbitrary actor id",async()=>{
  const root={...scope,email:"fixture-root",role:"root",actorId:null};
  const f=fixture();f.changeMe({...me,email:root.email,role:"root"});f.changeOrg({...org,members:[],isOwner:true});
  f.changeAck({workspace:{...project,created_by:99}});assert.equal((await f.run(root)).kind,"ack");
  assert.equal(sameProjectScope(root,org),false);
  assert.equal(sameProjectScope({...root,actorId:4},{...org,isOwner:true}),false);
});
test("unavailable preflight or abort sends no mutation, lost/malformed receipt remains unknown",async()=>{
  const f=fixture();f.beforeRead(()=>{throw Error("unavailable")});
  assert.deepEqual(await f.run(),{kind:"unavailable"});assert.deepEqual(f.calls,[]);
  const hidden=fixture();hidden.beforeRead(()=>hidden.abort.abort());
  assert.deepEqual(await hidden.run(),{kind:"stale"});assert.deepEqual(hidden.calls,[]);
  const lost=fixture();lost.beforeCreate(()=>{throw Error("lost response")});
  assert.deepEqual(await lost.run(),{kind:"unknown"});assert.deepEqual(lost.calls,[[5,"Plan"]]);
  for(const workspace of [undefined,{...project,id:0},{...project,group_id:9},{...project,name:"Other"},{...project,slug:""},{...project,created_by:99}]) {
    const f=fixture();f.changeAck({workspace});assert.deepEqual(await f.run(),{kind:"unknown"});assert.equal(f.calls.length,1);
  }
});
test("a departure after dispatch ignores even a matching late receipt",async()=>{
  const f=fixture();f.beforeCreate(()=>f.abort.abort());
  assert.deepEqual(await f.run(),{kind:"stale"});assert.deepEqual(f.calls,[[5,"Plan"]]);
});
test("read-only recovery admits exact acknowledgement only, never another same-name project",()=>{
  for(const row of [{...project,id:11},{...project,group_id:6},{...project,name:"Different"},{...project,slug:"plan-3"},{...project,created_by:9}])
    assert.equal(confirmedProject(scope,project,{...org,workspaces:[row]}),false);
  assert.equal(confirmedProject(scope,project,{...org,groups:[{...group,name:"Renamed"}],workspaces:[project]}),false);
  assert.equal(matchesProjectAck(scope,"Plan",{...project,id:Number.MAX_SAFE_INTEGER+1}),false);
  assert.equal(confirmedProject(scope,project,{...org,workspaces:[{...project,id:11},project]}),true);
});
