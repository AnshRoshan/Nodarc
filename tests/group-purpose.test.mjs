import test from "node:test";
import assert from "node:assert/strict";
import {
  readGroupPurpose, saveGroupPurpose, validGroupPurpose,
  GroupPurposeUnavailable, GroupPurposeConflict, GroupPurposeUnconfirmed,
} from "../src/groupPurposeClient.ts";

const scope = {groupId:7,orgId:5,groupScope:"group",actorEmail:"manager@example.invalid",actorRole:"user"};
const snapshot = {group_id:7,org_id:5,scope:"group",purpose:"Plan work",can_manage:true};
const actor = {email:scope.actorEmail,role:scope.actorRole};
function fixture() {
  const calls=[], state={actor:{...actor},value:{...snapshot},status:200,hook:null};
  const controller=new AbortController();
  const send=async(path,init)=>{
    calls.push({path,...init});
    if (state.hook) { const reply=await state.hook(path,init); if(reply)return reply; }
    if(path==="/api/me")return Response.json(state.actor);
    assert.equal(path,"/api/groups/7/purpose");
    if(init.method==="PUT"){
      const body=JSON.parse(init.body);
      if(state.status!==200)return Response.json({}, {status:state.status});
      state.value={...state.value,purpose:body.purpose};
    }
    return Response.json({...state.value,ignored:"Never retain this"});
  };
  return {state,calls,controller,send,writes:()=>calls.filter(c=>c.method==="PUT"),
    read:()=>readGroupPurpose(scope,controller.signal,send),
    save:(review,value)=>saveGroupPurpose(scope,review,value,controller.signal,send)};
}

test("bounded plain text accepts empty and literal markup, rejects oversized/control-only content",()=>{
  for(const value of ["","<b>example</b>","é".repeat(140),"abc".repeat(90)])assert.equal(validGroupPurpose(value),true);
  for(const value of [" ","é".repeat(141),"x".repeat(281),"line\nbreak","bad\u007f","bad\u2028"])assert.equal(validGroupPurpose(value),false);
});
test("read binds exact actor and current group/org scope, no credentials beyond same origin",async()=>{
  const f=fixture();
  assert.deepEqual(await f.read(),snapshot);
  assert.deepEqual(f.calls.map(c=>c.path),["/api/me","/api/groups/7/purpose","/api/me"]);
  assert.ok(f.calls.every(c=>!c.method&&c.cache==="no-store"&&c.credentials==="same-origin"&&c.redirect==="error"));
  for(const field of ["group_id","org_id","scope","can_manage","purpose"]){
    const f=fixture();f.state.value[field]=field==="scope"?"personal":null;
    await assert.rejects(f.read,GroupPurposeUnavailable);
  }
});
test("ordinary member cannot submit and changed current authorization or value requires a new review",async()=>{
  const ordinary=fixture();ordinary.state.value.can_manage=false;
  const review=await ordinary.read();
  await assert.rejects(()=>ordinary.save(review,"New"),GroupPurposeUnavailable);
  assert.equal(ordinary.writes().length,0);
  for(const change of [{purpose:"Newer"},{can_manage:false}]){
    const f=fixture();const review=await f.read();Object.assign(f.state.value,change);
    await assert.rejects(()=>f.save(review,"Other"),GroupPurposeConflict);
    assert.equal(f.writes().length,0);
  }
});
test("same-organization account switch during purpose proof blocks review or write",async()=>{
  for(const action of ["read","save"]){
    const f=fixture();let review=action==="save"?await f.read():null;
    f.state.hook=async(path,init)=>{
      if(path.endsWith("/purpose")&&!init.method)f.state.actor={email:"other@example.invalid",role:"admin"};
    };
    await assert.rejects(review?f.save(review,"Change"):f.read(),GroupPurposeUnavailable);
    assert.equal(f.writes().length,0);
  }
});
test("aborted non-cooperative final identity proof cannot proceed to a write",async()=>{
  const f=fixture(),review=await f.read();let reads=0;
  f.state.hook=async path=>{if(path==="/api/me"&&++reads===2)f.controller.abort()};
  await assert.rejects(()=>f.save(review,"Change"),{name:"AbortError"});
  assert.equal(f.writes().length,0);
});
test("save and clear send the exact reviewed value once, valid matching receipt only",async()=>{
  const f=fixture(),review=await f.read();
  const saved=await f.save(review,"<b>Plan next</b>");
  assert.equal(saved.purpose,"<b>Plan next</b>");
  assert.deepEqual(JSON.parse(f.writes()[0].body),{expected:"Plan work",purpose:"<b>Plan next</b>"});
  assert.equal(f.writes()[0].headers["X-Cortex-Purpose-Action"],"1");
  assert.equal((await f.save(saved,"")).purpose,"");
  assert.deepEqual(JSON.parse(f.writes()[1].body),{expected:"<b>Plan next</b>",purpose:""});
  assert.equal(f.writes().length,2);
});
test("server conflict is distinguished from interrupted or malformed receipts; never replay",async()=>{
  for(const failure of [409,503,"malformed","lost","switched"]){
    const f=fixture(),review=await f.read();
    f.state.hook=async(path,init)=>{
      if(init.method!=="PUT")return;
      if(typeof failure==="number")return Response.json({}, {status:failure});
      if(failure==="malformed")return Response.json({ok:true});
      if(failure==="lost")throw Error("Connection lost");
      f.state.actor={email:"other@example.invalid",role:"admin"};
    };
    await assert.rejects(()=>f.save(review,"Change"),failure===409?GroupPurposeConflict:GroupPurposeUnconfirmed);
    assert.equal(f.writes().length,1);
  }
});
