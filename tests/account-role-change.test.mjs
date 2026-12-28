import test from "node:test";
import assert from "node:assert/strict";
import { changeAccountRole, inspectRole, reviewRoleChange } from "../src/accountRoleChange.ts";

const manager={id:1,email:"manager",name:"Manager",role:"admin",org_id:7,org_name:"Team"};
const target={id:2,email:"member",name:"Member",role:"user",org_id:7,org_name:"Team"};
const other={...target,id:3,email:"other",org_id:8,org_name:"Elsewhere"};
const root={email:"owner",role:"root",name:"Owner",mfa:false};
const members=[manager,target], review=reviewRoleChange(manager,members,target,"admin");

function fixture(identity=manager, users=members, expectedTargetId=2) {
  const abort=new AbortController(), calls=[];
  let current=identity, roster=users, error=false, result={ok:true}, onList, onWrite;
  const send=async(path,init)=>{
    calls.push({path,init});
    assert.equal(init.signal,abort.signal);assert.equal(init.credentials,"same-origin");assert.equal(init.cache,"no-store");
    assert.equal(init.redirect,"error");assert.equal(init.referrerPolicy,"no-referrer");
    if(path==="/api/me") return new Response(JSON.stringify(current));
    if(path==="/api/admin/users") {
      if(onList) await onList();
      return new Response(JSON.stringify({users:roster}),{status:error?503:200});
    }
    assert.equal(path,`/api/admin/users/${expectedTargetId}`);
    assert.equal(init.method,"POST");assert.equal(init.headers["Content-Type"],"application/json");
    if(onWrite) await onWrite();
    return new Response(JSON.stringify(result));
  };
  return {abort,calls,send,writes:()=>calls.filter(x=>x.init.method==="POST"),setIdentity:x=>current=x,setRoster:x=>roster=x,
    fail:()=>error=true,result:x=>result=x,onList:x=>onList=x,onWrite:x=>onWrite=x};
}
test("role review is explicit; admin scopes to same organization and excludes self or unchanged role",()=>{
  assert.deepEqual(review.target,target);assert.equal(review.next,"admin");
  for(const [me,rows,t,next] of [[manager,members,manager,"user"],[manager,members,target,"user"],
    [manager,[...members,other],other,"admin"],[{...manager,role:"user"},members,target,"admin"],
    [manager,[target],target,"admin"],[manager,members,target,"root"]])
    assert.equal(reviewRoleChange(me,rows,t,next),null);
  assert.ok(reviewRoleChange(root,[target,other],other,"admin"));
});
test("explicit confirmation posts only the reviewed role and reads identity and scope freshly",async()=>{
  const f=fixture();
  assert.deepEqual(await changeAccountRole(review,false,f.abort.signal,f.send),{kind:"stale"});
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(await changeAccountRole(review,true,f.abort.signal,f.send),{kind:"saved"});
  assert.deepEqual(f.calls.map(x=>x.path),["/api/me","/api/admin/users","/api/me","/api/admin/users/2"]);
  assert.deepEqual(JSON.parse(f.writes()[0].init.body),{role:"admin"});
  const owner=fixture(root,[target,other],3), across=reviewRoleChange(root,[target,other],other,"admin");
  assert.equal((await changeAccountRole(across,true,owner.abort.signal,owner.send)).kind,"saved");
  assert.equal(owner.writes()[0].path,"/api/admin/users/3");
});
test("changed current role, login/display name, organization assignment or manager role blocks before write",async()=>{
  for(const changed of [{...target,role:"admin"},{...target,email:"renamed"},{...target,name:"Changed"},
    {...target,org_id:8,org_name:"Elsewhere"},{...target,org_name:"Renamed"}]) {
    const f=fixture();f.setRoster([manager,changed]);
    assert.deepEqual(await changeAccountRole(review,true,f.abort.signal,f.send),{kind:"stale"});assert.deepEqual(f.writes(),[]);
  }
  for(const actor of [{...manager,role:"user"},{...manager,org_id:8,org_name:"Elsewhere"},{...manager,id:99}]) {
    const f=fixture();f.setRoster([actor,target]);
    assert.equal((await changeAccountRole(review,true,f.abort.signal,f.send)).kind,"stale");assert.deepEqual(f.writes(),[]);
  }
  const switched=fixture();switched.onList(()=>switched.setIdentity(root));
  assert.equal((await changeAccountRole(review,true,switched.abort.signal,switched.send)).kind,"stale");
  assert.deepEqual(switched.writes(),[]);
});
test("failed or aborted preflight never changes role; malformed/failed sent request is uncertain",async()=>{
  const unavailable=fixture();unavailable.fail();
  assert.deepEqual(await changeAccountRole(review,true,unavailable.abort.signal,unavailable.send),{kind:"unavailable"});
  assert.deepEqual(unavailable.writes(),[]);
  const hidden=fixture();hidden.onList(()=>hidden.abort.abort());
  assert.deepEqual(await changeAccountRole(review,true,hidden.abort.signal,hidden.send),{kind:"stale"});
  assert.deepEqual(hidden.writes(),[]);
  for(const output of [null,{}, {ok:false},{ok:true,extra:1}]) {
    const f=fixture();f.result(output);
    assert.equal((await changeAccountRole(review,true,f.abort.signal,f.send)).kind,"uncertain");
    assert.equal(f.writes().length,1);
  }
  const f=fixture();f.onWrite(()=>{throw Error("lost reply")});assert.equal((await changeAccountRole(review,true,f.abort.signal,f.send)).kind,"uncertain");
  f.setRoster([manager,{...target,role:"admin"}]);
  assert.deepEqual(await inspectRole(review,f.abort.signal,f.send),{kind:"current",role:"admin"});
  assert.equal(f.writes().length,1); // inspection never resends or proves the original mutation
});
