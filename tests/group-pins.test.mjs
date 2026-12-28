import test from "node:test";
import assert from "node:assert/strict";
import { changeGroupPin, parseGroupPins, readGroupPins, PinsUnavailable } from "../src/groupPinsClient.ts";

const scope={groupId:7,orgId:5,groupScope:"group",actorEmail:"fixture@example.invalid",actorRole:"user",actorId:1};
const row=(id,at=1)=>({message_id:id,pinned_at:at,author:"Current name",excerpt:"<img src=x> plain text",truncated:false});
function fixture(opts={}){
  const state={owner:1,group:7,org:5,kind:"group",memberIds:[1,2],email:scope.actorEmail,role:scope.actorRole,manage:true,pins:[row(9)],...opts};
  const calls=[];
  const transport={
    read:async(path,init)=>{calls.push({path,...init});
      if(path==="/api/me") return {email:state.email,role:state.role};
      return {group:{id:state.group,org_id:state.org,scope:state.kind,created_by:state.owner},member_ids:state.memberIds};
    },
    pins:async(path,init)=>{calls.push({path,...init});
      if(state.denial)throw Object.assign(new Error("denied"),{status:state.denial});
      if(init.method==="GET")return {pins:state.pins,can_manage:state.manage,limit:20};
      if(state.uncertain)throw Error("lost receipt");
      const id=Number(path.split("/").at(-1));const pin=init.method==="PUT";
      return {message_id:id,pinned:pin,changed:true};
    },
  };
  return {calls,state,transport};
}
const writes=f=>f.calls.filter(c=>c.method!=="GET");

test("bounded parser preserves only current plain-text safe fields; rejects duplicate and unordered rows",()=>{
  assert.deepEqual(parseGroupPins({pins:[{...row(3),private_field:"discard"}],can_manage:false,limit:20}),{
    pins:[{messageId:3,pinnedAt:1,author:"Current name",excerpt:"<img src=x> plain text",truncated:false}],canManage:false,limit:20,
  });
  for(const pins of [[row(1),row(1)],[row(1),row(2)], [row(3,2),row(1,3)],
    [row(-1)],[{...row(2),excerpt:"界".repeat(161)}],Array.from({length:21},(_,i)=>row(21-i))]){
    assert.throws(()=>parseGroupPins({pins,can_manage:true,limit:20}));
  }
});
test("current actor and group must match, and GET uses only current group path",async()=>{
  const f=fixture(),signal=new AbortController().signal;
  assert.equal((await readGroupPins(scope,signal,f.transport)).canManage,true);
  assert.deepEqual(f.calls.map(x=>x.path),["/api/me","/api/groups/7","/api/groups/7/pins","/api/me"]);
  assert.ok(f.calls.every(x=>x.method==="GET"&&x.signal===signal&&!x.body));
  for(const stale of [{group:8},{org:6},{kind:"personal"},{memberIds:[2]},{email:"changed"},{role:"admin"},{denial:404}]){
    const g=fixture(stale);await assert.rejects(()=>readGroupPins(scope,signal,g.transport),PinsUnavailable);
  }
});
test("ordinary shared members can read but never send manager changes",async()=>{
  const f=fixture({owner:2,manage:false});
  const signal=new AbortController().signal;
  assert.equal((await readGroupPins(scope,signal,f.transport)).canManage,false);
  await assert.rejects(()=>changeGroupPin(scope,{messageId:8,pin:true},signal,f.transport,()=>true),/Only current group managers/);
  assert.equal(writes(f).length,0);
});
test("pin and unpin send only the explicit scoped ID and action marker",async()=>{
  for(const pin of [true,false]) {
    const f=fixture(),signal=new AbortController().signal, id=pin?8:9;
    assert.equal(await changeGroupPin(scope,{messageId:id,pin},signal,f.transport,()=>true),"changed");
    assert.deepEqual(writes(f),[{path:`/api/groups/7/pins/${id}`,method:pin?"PUT":"DELETE",headers:{"X-Cortex-Pin-Action":"1"},signal}]);
  }
});
test("existing desired state, full collection, and abandoned visits prevent writes",async()=>{
  const signal=new AbortController().signal;
  const f=fixture();assert.equal(await changeGroupPin(scope,{messageId:9,pin:true},signal,f.transport,()=>true),"unchanged");
  assert.equal(writes(f).length,0);
  const full=fixture({pins:Array.from({length:20},(_,i)=>row(20-i))});
  await assert.rejects(()=>changeGroupPin(scope,{messageId:21,pin:true},signal,full.transport,()=>true),/limit/);
  assert.equal(writes(full).length,0);
  const stopped=fixture();await assert.rejects(()=>changeGroupPin(scope,{messageId:8,pin:true},signal,stopped.transport,()=>false),{name:"AbortError"});
  assert.equal(writes(stopped).length,0);
});
test("an uncertain mutation is not automatically replayed",async()=>{
  const f=fixture({uncertain:true}),signal=new AbortController().signal;
  await assert.rejects(()=>changeGroupPin(scope,{messageId:8,pin:true},signal,f.transport,()=>true),/lost receipt/);
  assert.equal(writes(f).length,1);
});
