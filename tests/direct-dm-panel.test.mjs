import test from "node:test";
import assert from "node:assert/strict";
import { resolveDirectDmPanelScope, directDmPanelKey, safeDirectSelection, incomingConsentKey, verifiedReceipt, directProgress, bindDirectDmPanelExit } from "../src/directDmPanelState.ts";
const user={id:1,email:"viewer@example.invalid",name:"Viewer",role:"user"};
const peer={id:2,email:"peer@example.invalid",name:"Peer",role:"admin"};
const me={...user,mfa:false}, roster=[user,peer], target={kind:"dm",userId:2};
const offer={id:"1".repeat(64),role:"receiver",state:"offered",name:"fixture.txt",size:3,sha256:"2".repeat(64),expires_at:2000};

test("scope requires current human viewer and distinct same-organization roster peer",()=>{
  const result=resolveDirectDmPanelScope(7,"user:1",me,roster,target);
  assert.equal(result.viewer.id,1);assert.equal(result.peer.id,2);assert.equal(result.orgId,7);
  assert.notEqual(directDmPanelKey(result),directDmPanelKey({...result,orgId:8}));
  for(const args of [[null,"user:1",me,roster,target],[7,"user:2",me,roster,target],[7,"root",{...me,role:"root"},roster,target],
    [7,"user:1",me,[user],target],[7,"user:1",me,[user,{...peer,role:"root"}],target],[7,"user:1",me,roster,{kind:"group"}],[7,"user:1",me,roster,{kind:"dm",userId:1}]])
    assert.equal(resolveDirectDmPanelScope(...args),null);
});
test("admission rejects oversized, empty, invalid or visually deceptive names without reading bytes",()=>{
  assert.equal(safeDirectSelection({name:"report.pdf",size:1}),true);
  assert.equal(safeDirectSelection({name:"✓.txt",size:16*1024*1024}),true);
  for(const name of ["/path","a\\b",".."," padded ","x\u202Etxt","x\ud800","x".repeat(256)])
    assert.equal(safeDirectSelection({name,size:1}),false);
  for(const size of [0,-1,NaN,1.5,16*1024*1024+1])assert.equal(safeDirectSelection({name:"x",size}),false);
});
test("incoming consent is bound to the exact current offered manifest and expiry",()=>{
  const acceptedView={state:"incoming",transfer:offer}, key=incomingConsentKey(acceptedView,1000);
  assert.ok(key);
  for(const changed of [{id:"3".repeat(64)},{name:"other"},{size:4},{sha256:"4".repeat(64)},{expires_at:2001}])
    assert.notEqual(incomingConsentKey({state:"incoming",transfer:{...offer,...changed}},1000),key);
  assert.equal(incomingConsentKey(acceptedView,2000001),null);
  assert.equal(incomingConsentKey({state:"accepted",transfer:offer},1000),null);
  assert.equal(incomingConsentKey({state:"incoming",transfer:{...offer,role:"sender"}},1000),null);
});
test("receipt admission only accepts exact verified inert Blob, and progress labels distinguish queue vs verification",()=>{
  const good={name:offer.name,size:3,sha256:offer.sha256,blob:new Blob(["abc"],{type:"application/octet-stream"})};
  assert.equal(verifiedReceipt(good,offer),true);
  for(const bad of [{...good,name:"different"},{...good,sha256:"3".repeat(64)},{...good,blob:new Blob(["abc"],{type:"text/html"})},
    {...good,blob:new Blob(["a"],{type:"application/octet-stream"})},undefined])assert.equal(verifiedReceipt(bad,offer),false);
  assert.deepEqual(directProgress({state:"transferring",transfer:{...offer,role:"sender"},progress:9}),
    {bytes:3,total:3,percent:100,label:"Queued locally; recipient verification is pending."});
  assert.equal(directProgress({state:"transferring",transfer:offer,progress:2}).percent,66);
  assert.equal(directProgress({state:"waiting",transfer:offer}),null);
});

test("pagehide alone synchronously ends a direct DM visit, without awaiting visibilitychange",()=>{
  const doc=Object.assign(new EventTarget(),{hidden:false}),page=new EventTarget();
  const abort=new AbortController();let disposed=0;
  const detach=bindDirectDmPanelExit(doc,page,()=>{abort.abort();disposed++;});
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(disposed,0);
  page.dispatchEvent(new Event("pagehide"));
  assert.equal(doc.hidden,false);
  assert.equal(abort.signal.aborted,true);
  assert.equal(disposed,1);
  doc.hidden=true;doc.dispatchEvent(new Event("visibilitychange"));
  page.dispatchEvent(new Event("pagehide"));
  assert.equal(disposed,1);
  detach();
  page.dispatchEvent(new Event("pageshow"));
  assert.equal(disposed,1);
});

test("detaching a completed panel removes both page and visibility listeners",()=>{
  const doc=Object.assign(new EventTarget(),{hidden:false}),page=new EventTarget();
  let closed=0;
  const detach=bindDirectDmPanelExit(doc,page,()=>closed++);
  detach();
  doc.hidden=true;
  page.dispatchEvent(new Event("pagehide"));
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(closed,0);
});
