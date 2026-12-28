import { test } from "node:test";
import assert from "node:assert/strict";
import { changeMembership, readMembership, eligible, selectableEnrollmentIds, membershipAccountLabel, MembershipUnavailable, removeMembershipGroup, updateMembershipGroup } from "../src/groupMembershipClient.ts";

const member = (id, role="user") => ({id,role,email:`user-${id}@example.invalid`,name:`Member ${id}`});
function fixture({actor=1, role="user", group=7, org=5, owner=1, enrolled=[1,2], delay=async()=>{}, status=200}={}) {
  const state={actor, role, group, org, owner, enrolled, status, groupName:"Current"};
  const calls=[];
  const roster=[member(1),member(2),member(3),member(4,"admin")];
  const response=(value,status=200)=>new Response(JSON.stringify(value),{status});
  const scope={groupId:7,orgId:5,actorEmail:member(actor,role).email,actorRole:role};
  const abort=new AbortController();
  function row() { return {id:state.group,org_id:state.org,name:state.groupName,scope:"group",created_by:state.owner}; }
  const send=async(path,opts={})=>{
    calls.push({path,...opts});
    await delay(path);
    if (path==="/api/me") return response(member(state.actor,state.role));
    if (path==="/api/org?org=5") return response({org:{id:state.org},groups:[row()],members:roster,isOwner:state.role==="root",workspaces:[]});
    if (path==="/api/groups/7") return response({group:row(),workspaces:[],member_ids:state.enrolled},state.status);
    return response({ok:true});
  };
  return {scope,abort,send,calls,state,row,roster};
}

test("membership reads the selected group independently of the active workspace",async()=>{
  const f=fixture();
  const snapshot=await readMembership(f.scope,f.abort.signal,f.send);
  assert.equal(snapshot.detail.group.id,7);
  assert.equal(snapshot.canManage,true);assert.equal(snapshot.canLeave,false);
  assert.ok(f.calls.every(c=>c.credentials==="same-origin"&&c.cache==="no-store"&&c.redirect==="error"));
  assert.ok(f.calls.every(c=>!c.method));
  const changed=updateMembershipGroup(f.row(),{...snapshot.detail,group:{...f.row(),created_by:2}});
  assert.equal(changed.created_by,2);assert.equal(changed.member_count,2);
  assert.equal(updateMembershipGroup({...f.row(),id:8},snapshot.detail).id,8);
});

test("only same-scope existing members are eligible for ownership and members may leave",async()=>{
  for(const [actor,role,manage,leave] of [[1,"user",true,false],[2,"user",false,true],[4,"admin",true,false],[99,"root",true,false]]) {
    const f=fixture({actor,role});
    const s=await readMembership(f.scope,f.abort.signal,f.send);
    assert.equal(s.canManage,manage);assert.equal(s.canLeave,leave);
    assert.equal(eligible(s,{kind:"leave",expectedOwnerId:1}),leave);
    assert.equal(eligible(s,{kind:"transfer",expectedOwnerId:1,memberId:2}),manage);
    for(const memberId of [1,3,999]) assert.equal(eligible(s,{kind:"transfer",expectedOwnerId:1,memberId}),false);
  }
});

test("explicit transfer sends one CAS request, never removes the previous owner",async()=>{
  const f=fixture();
  const snapshot=await readMembership(f.scope,f.abort.signal,f.send);
  await changeMembership(f.scope,snapshot,{kind:"transfer",expectedOwnerId:1,memberId:2},f.abort.signal,f.send);
  const writes=f.calls.filter(c=>c.method);
  assert.equal(writes.length,1);
  assert.equal(writes[0].path,"/api/groups/7/owner");
  assert.equal(writes[0].headers["X-Cortex-Membership-Action"],"1");
  assert.deepEqual(JSON.parse(writes[0].body),{expected_owner_id:1,user_id:2});
});

test("current actor leaving uses the self-leave route and no user ID",async()=>{
  const f=fixture({actor:2});
  const snapshot=await readMembership(f.scope,f.abort.signal,f.send);
  await changeMembership(f.scope,snapshot,{kind:"leave",expectedOwnerId:1},f.abort.signal,f.send);
  const writes=f.calls.filter(c=>c.method);
  assert.equal(writes.length,1);
  assert.equal(writes[0].path,"/api/groups/7/leave");
  assert.equal(writes[0].body,undefined);
});

test("fresh owner, roster, identity, access, and selected group must still agree",async()=>{
  const action={kind:"transfer",expectedOwnerId:1,memberId:2};
  for(const stale of [{owner:2},{enrolled:[1]},{actor:2},{group:8},{org:6},{status:403}]) {
    const f=fixture(),before=await readMembership(f.scope,f.abort.signal,f.send);
    Object.assign(f.state,stale);
    await assert.rejects(()=>changeMembership(f.scope,before,action,f.abort.signal,f.send));
    assert.equal(f.calls.filter(c=>c.method).length,0);
  }
});

test("aborted visits do not send a write even if a late read resolves",async()=>{
  const f=fixture(),before=await readMembership(f.scope,f.abort.signal,f.send);
  f.abort.abort();
  await assert.rejects(()=>changeMembership(f.scope,before,{kind:"transfer",expectedOwnerId:1,memberId:2},f.abort.signal,f.send),{name:"AbortError"});
  assert.equal(f.calls.filter(c=>c.method).length,0);
});

test("a changed bulk roster cannot add unexpected people",async()=>{
  const f=fixture(),before=await readMembership(f.scope,f.abort.signal,f.send);
  f.state.enrolled=[1,2,3];
  await assert.rejects(()=>changeMembership(f.scope,before,{kind:"add_all",expectedOwnerId:1,memberIds:[3,4]},f.abort.signal,f.send));
  assert.equal(f.calls.filter(c=>c.method).length,0);
});

test("a denied group clears access without leaking details",async()=>{
  const f=fixture({status:404});
  await assert.rejects(()=>readMembership(f.scope,f.abort.signal,f.send),e=>e instanceof MembershipUnavailable&&e.groupAccessLost===true);
});

test("departed group removal is exact and preserves unrelated workspaces and members",()=>{
  const groups=[{id:7},{id:8},{id:9}], workspaces=[{id:22,group_id:7},{id:32,group_id:8},{id:42,group_id:7}];
  const roster=[member(1),member(2)];
  const org={groups,workspaces,members:roster,org:{id:5},isOwner:false};
  const {inaccessible,remaining}=removeMembershipGroup(org,7);
  assert.deepEqual([...inaccessible],[22,42]);
  assert.deepEqual(remaining.groups,[groups[1],groups[2]]);
  assert.deepEqual(remaining.workspaces,[workspaces[1]]);
  assert.equal(remaining.members,roster);
  assert.equal(org.workspaces.length,3);
});

test("single-person membership actions distinguish accounts sharing a display name", async () => {
  const f=fixture();
  f.roster[1].name=f.roster[2].name="Alex";
  const snapshot=await readMembership(f.scope,f.abort.signal,f.send);
  const [a,b]=snapshot.roster.slice(1,3);
  assert.equal(membershipAccountLabel(a),"Alex (user-2@example.invalid)");
  assert.equal(membershipAccountLabel(b),"Alex (user-3@example.invalid)");
  assert.equal(membershipAccountLabel({...a,name:""}),a.email);
  assert.equal(membershipAccountLabel({...a,name:a.email}),a.email);
  await changeMembership(f.scope,snapshot,{kind:"add",memberId:b.id,expectedOwnerId:1},f.abort.signal,f.send);
  const writes=f.calls.filter(c=>c.method);
  assert.equal(writes.length,1);
  assert.deepEqual(JSON.parse(writes[0].body),{user_id:3});
});

test("changed recipient login or display name requires a new review for add, remove and handoff", async () => {
  for (const kind of ["add","remove","transfer"]) for (const field of ["email","name"]) {
    const f=fixture(),memberId=kind==="add"?3:2;
    const before=await readMembership(f.scope,f.abort.signal,f.send);
    f.roster.find(m=>m.id===memberId)[field]=field==="email"?"new@example.invalid":"New name";
    await assert.rejects(changeMembership(f.scope,before,{kind,memberId,expectedOwnerId:1},f.abort.signal,f.send),
      /Membership changed/);
    assert.equal(f.calls.filter(c=>c.method).length,0);
  }
});

test("bulk add requires fresh review when a displayed recipient or group label changes", async () => {
  for (const change of ["name","email","groupName"]) {
    const f=fixture(), before=await readMembership(f.scope,f.abort.signal,f.send);
    if (change==="groupName") f.state.groupName="Renamed";
    else f.roster[3][change]=change==="name"?"Another name":"other@example.invalid";
    await assert.rejects(changeMembership(f.scope,before,{kind:"add_all",expectedOwnerId:1,memberIds:[3,4]},f.abort.signal,f.send),/Membership changed/);
    assert.equal(f.calls.filter(c=>c.method).length,0);
  }
});

test("bulk review preserves exact accounts across roster reordering and irrelevant label changes", async () => {
  const f=fixture(), before=await readMembership(f.scope,f.abort.signal,f.send);
  f.roster[1].name="Already enrolled"; f.roster.reverse();
  await changeMembership(f.scope,before,{kind:"add_all",expectedOwnerId:1,memberIds:[3,4]},f.abort.signal,f.send);
  assert.deepEqual(f.calls.filter(c=>c.method).map(c=>JSON.parse(c.body).user_id),[3,4]);
});

test("selected enrollment posts only the explicitly reviewed subset, never unselected new or unchanged accounts", async () => {
  const f=fixture();f.roster.push(member(5),member(6));
  const before=await readMembership(f.scope,f.abort.signal,f.send);
  assert.deepEqual([...selectableEnrollmentIds(before)],[3,4,5,6]);
  f.roster.push(member(7));f.state.enrolled=[1,2,4]; // unrelated new/enrolled accounts do not expand the subset
  const action={kind:"add_selected",expectedOwnerId:1,memberIds:[3,5]};
  await changeMembership(f.scope,before,action,f.abort.signal,f.send);
  assert.deepEqual(f.calls.filter(c=>c.method==="POST").map(c=>JSON.parse(c.body).user_id),[3,5]);
});

test("selected enrollment rejects empty, duplicate, owner, self, enrolled, absent and stale recipients", async () => {
  const f=fixture({actor:4,role:"admin"}), before=await readMembership(f.scope,f.abort.signal,f.send);
  assert.deepEqual([...selectableEnrollmentIds(before)],[3]);
  for(const ids of [[],[3,3],[1],[2],[4],[999],[3,999]]) {
    const action={kind:"add_selected",expectedOwnerId:1,memberIds:ids};
    assert.equal(eligible(before,action),false);
    await assert.rejects(changeMembership(f.scope,before,action,f.abort.signal,f.send),/Membership changed/);
  }
  assert.equal(f.calls.filter(c=>c.method==="POST").length,0);
  const ordinary=fixture({actor:2}), enrolled=await readMembership(ordinary.scope,ordinary.abort.signal,ordinary.send);
  assert.deepEqual([...selectableEnrollmentIds(enrolled)],[]);
  assert.equal(eligible(enrolled,{kind:"add_selected",expectedOwnerId:1,memberIds:[3]}),false);
});

test("selected enrollment requires exact reviewed labels, roles, owner and group before any write", async () => {
  for(const drift of ["name","email","role","enrolled","owner","groupName"]) {
    const f=fixture(), before=await readMembership(f.scope,f.abort.signal,f.send);
    if(drift==="owner") f.state.owner=2;
    else if(drift==="groupName") f.state.groupName="Renamed";
    else if(drift==="enrolled") f.state.enrolled=[1,2,3];
    else f.roster[2][drift]=drift==="role"?"admin":`changed-${drift}`;
    await assert.rejects(changeMembership(f.scope,before,{kind:"add_selected",expectedOwnerId:1,memberIds:[3,4]},f.abort.signal,f.send));
    assert.equal(f.calls.filter(c=>c.method==="POST").length,0);
  }
});

test("selected batch stops at its first unconfirmed addition; no replay or later recipients", async () => {
  const f=fixture();f.roster.push(member(5));
  const before=await readMembership(f.scope,f.abort.signal,f.send), mutations=[];
  const transport=async(path,opts)=>{
    if(opts.method==="POST"){
      const id=JSON.parse(opts.body).user_id;mutations.push(id);
      if(id===4) return new Response("unavailable",{status:503});
    }
    return f.send(path,opts);
  };
  await assert.rejects(changeMembership(f.scope,before,{kind:"add_selected",expectedOwnerId:1,memberIds:[3,4,5]},f.abort.signal,transport),
    /Some additions may have completed/);
  assert.deepEqual(mutations,[3,4]);
});

for (const kind of ["add_all","add_selected"]) {
  test(`${kind} enrollment rechecks the live actor after current roster proof`, async () => {
    const f=fixture(),before=await readMembership(f.scope,f.abort.signal,f.send);
    let reads=0;
    const send=async (path,opts)=>{
      if(path==="/api/me"&&++reads===2) return new Response(JSON.stringify(member(4,"admin")));
      return f.send(path,opts);
    };
    await assert.rejects(changeMembership(f.scope,before,{kind,expectedOwnerId:1,memberIds:[3,4]},f.abort.signal,send),
      /signed-in account changed/);
    assert.equal(f.calls.filter(c=>c.method==="POST").length,0);
  });

  test(`${kind} batch stops after the first addition if another eligible manager signs in`, async () => {
    const f=fixture();f.roster.push(member(5),member(6),member(7,"admin"));
    const before=await readMembership(f.scope,f.abort.signal,f.send);
    const ids=kind==="add_all"?[3,4,5,6,7]:[3,5,6];
    const send=async(path,opts)=>{
      const response=await f.send(path,opts);
      if(opts.method==="POST"){
        f.state.actor=7;f.state.role="admin"; // same org, independent group-management authority
      }
      return response;
    };
    await assert.rejects(changeMembership(f.scope,before,{kind,expectedOwnerId:1,memberIds:ids},f.abort.signal,send),
      /Some additions may have completed/);
    assert.deepEqual(f.calls.filter(c=>c.method==="POST").map(c=>JSON.parse(c.body).user_id),[3]);
  });

  test(`${kind} batch cannot dispatch another addition after aborting a non-cooperative later actor read`, async () => {
    const f=fixture(),before=await readMembership(f.scope,f.abort.signal,f.send);
    let actorReads=0;
    const send=async(path,opts)=>{
      const response=await f.send(path,opts);
      if(path==="/api/me"&&++actorReads===3) f.abort.abort();
      return response;
    };
    await assert.rejects(changeMembership(f.scope,before,{kind,expectedOwnerId:1,memberIds:[3,4]},f.abort.signal,send),
      /Some additions may have completed/);
    assert.deepEqual(f.calls.filter(c=>c.method==="POST").map(c=>JSON.parse(c.body).user_id),[3]);
  });
}
