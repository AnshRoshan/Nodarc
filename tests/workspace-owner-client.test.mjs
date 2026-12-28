import test from "node:test";
import assert from "node:assert/strict";
import { readWorkspaceOwner, handoffWorkspaceOwner, WorkspaceOwnerStale, WorkspaceOwnerUnconfirmed } from "../src/workspaceOwnerClient.ts";

const person = (id, role="user") => ({id, role, name:`Person ${id}`, email:`person-${id}@example.invalid`});
function fixture({actor=1,role="user",groupScope="group",owner=1,groupOwner=5,memberIds=[1,2,5]}={}) {
  const roster=[person(1),person(2),person(3),person(4,"admin"),person(5)];
  const state={
    identity:person(actor,role), orgId:7, isOwner:role==="root", roster,
    group:{id:8,org_id:7,name:"Engineering",scope:groupScope,created_by:groupOwner},
    workspace:{id:9,group_id:8,created_by:owner,name:"Docs",slug:"docs"},
    memberIds, status:200,
  };
  const scope={orgId:7, groupId:8, workspaceId:9, actorEmail:state.identity.email,
    actorRole:role, actorId:role==="root"?null:actor};
  const controller=new AbortController(), calls=[];
  const send=async(path,opts={})=>{
    calls.push({path,...opts}); if(state.hook) await state.hook(path,opts);
    if(path==="/api/me") return Response.json(state.identity);
    if(path==="/api/org?org=7") return Response.json({org:{id:state.orgId},groups:[state.staleGroup??state.group],
      workspaces:[state.staleWorkspace??state.workspace],members:state.roster,isOwner:state.isOwner});
    if(path==="/api/groups/8") return Response.json({group:state.group,workspaces:[state.workspace],member_ids:state.memberIds},{status:state.status});
    if(path==="/api/workspaces/9/owner"&&opts.method==="POST") {
      if(state.noAck) throw new Error("Network interrupted");
      return Response.json({ok:true});
    }
    throw new Error("Unexpected request");
  };
  const read=()=>readWorkspaceOwner(scope,controller.signal,send);
  const confirm=(review,target,confirmed=true)=>handoffWorkspaceOwner(scope,review,target,confirmed,controller.signal,send);
  return {state,scope,controller,calls,read,confirm,writes:()=>calls.filter(c=>c.method)};
}

test("shared groups allow workspace creator, group owner and managers to choose only existing ordinary/admin members",async()=>{
  for(const [actor,role,canManage] of [[1,"user",true],[5,"user",true],[2,"user",false],[4,"admin",true],[99,"root",true]]) {
    const f=fixture({actor,role}), review=await f.read();
    assert.equal(review.canManage,canManage);
    assert.deepEqual(review.candidates.map(m=>m.id),canManage?[2,5]:[]);
    assert.ok(f.calls.every(c=>c.credentials==="same-origin"&&c.cache==="no-store"&&c.redirect==="error"));
  }
  const org=fixture({groupScope:"org"});
  assert.deepEqual((await org.read()).candidates.map(m=>m.id),[2,3,4,5]);
  await assert.rejects(fixture({groupScope:"personal"}).read);
});

test("explicit confirmation of a selected candidate binds exact workspace and group ownership",async()=>{
  const f=fixture(), r=await f.read(), target=r.candidates[0];
  await assert.rejects(()=>f.confirm(r,target,false));
  await assert.rejects(()=>f.confirm(r,person(3)));
  assert.equal(f.writes().length,0);
  await f.confirm(r,target);
  const writes=f.writes();
  assert.equal(writes.length,1);
  assert.equal(writes[0].path,"/api/workspaces/9/owner");
  assert.equal(writes[0].headers["X-Cortex-Membership-Action"],"1");
  assert.deepEqual(JSON.parse(writes[0].body),{user_id:2,expected_owner_id:1,expected_group_id:8});
});

test("changed owner, group, identity, workspace labels or eligible member abort before POST",async()=>{
  for(const change of [
    s=>{s.workspace={...s.workspace,created_by:5};}, s=>{s.workspace={...s.workspace,name:"Different"};},
    s=>{s.group={...s.group,created_by:2};}, s=>{s.group={...s.group,name:"Another"};},
    s=>{s.workspace={...s.workspace,group_id:10};}, s=>{s.orgId=44;}, s=>{s.status=403;},
    s=>{s.identity=person(2);}, s=>{s.memberIds=[1,5];},
    s=>{s.roster=s.roster.map(m=>m.id===2?{...m,email:"changed@example.invalid"}:m);},
    s=>{s.staleWorkspace={...s.workspace,created_by:5};}, s=>{s.roster=s.roster.map(m=>m.id===1?{...m,id:55}:m);}
  ]) {
    const f=fixture(), r=await f.read(); change(f.state);
    await assert.rejects(()=>f.confirm(r,r.candidates[0])); assert.equal(f.writes().length,0);
  }
});

test("a superseded confirmation does not issue any write despite a delayed noncooperative read",async()=>{
  const f=fixture(), r=await f.read();
  let pending, started;
  const gate=new Promise(resolve=>{pending=resolve});
  const entered=new Promise(resolve=>{started=resolve});
  f.state.hook=async path=>{if(path==="/api/groups/8"){started();await gate}};
  const transfer=f.confirm(r,r.candidates[0]);
  await entered; f.controller.abort(); pending();
  await assert.rejects(transfer,{name:"AbortError"}); assert.equal(f.writes().length,0);
});

test("an uncertain ownership write is not replayed",async()=>{
  const f=fixture(),r=await f.read();
  f.state.noAck=true;
  await assert.rejects(()=>f.confirm(r,r.candidates[0]),WorkspaceOwnerUnconfirmed);
  assert.equal(f.writes().length,1);
});


test("another eligible manager signing in during roster reads cannot receive the old review or dispatch its handoff",async()=>{
  for(const action of ["review","confirm"]) {
    const f=fixture(), review=action==="confirm"?await f.read():null;
    // The roster still contains the original owner and independently
    // authorized admin, so the existing ownership checks alone are satisfied.
    f.state.hook=async path=>{
      if(path==="/api/groups/8") f.state.identity=person(4,"admin");
    };
    const operation=review?f.confirm(review,review.candidates[0]):f.read();
    await assert.rejects(operation,WorkspaceOwnerStale);
    assert.equal(f.writes().length,0);
  }
});

test("aborting the final identity read fences review and handoff even if the adapter resolves",async()=>{
  for(const action of ["review","confirm"]) {
    const f=fixture(), review=action==="confirm"?await f.read():null;
    let reads=0;
    f.state.hook=async path=>{
      if(path==="/api/me"&&++reads===2) f.controller.abort();
    };
    const operation=review?f.confirm(review,review.candidates[0]):f.read();
    await assert.rejects(operation,{name:"AbortError"});
    assert.equal(f.writes().length,0);
  }
});
