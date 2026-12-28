import test from "node:test";
import assert from "node:assert/strict";
import { ReactionOverflowController, sameReactionSnapshot, usesReactionPages } from "../src/reactionOverflowController.ts";

const rows = (start, end) => Array.from({length:end-start}, (_,i) =>
  ({emoji:`r${String(i+start).padStart(3,"0")}`,count:1,mine:false}));
const page = (start,end,total) => ({ reactions:rows(start,end), reaction_overflow:total-end,
  reaction_next_offset:end<total?end:null });
const deferred = () => { let resolve; const promise=new Promise(r=>{resolve=r});return {promise,resolve}; };
function setup(fetchPage, initial=page(0,32,70), paged=true, kind="group"){
  const lifetime=new AbortController(), seen=[];
  const scope={viewer:"fixture",orgId:1,target:{kind,id:7},messageId:3,signal:lifetime.signal,isCurrent:()=>true};
  const controller=new ReactionOverflowController(scope,initial,paged,fetchPage,value=>seen.push(value));
  return {controller,lifetime,seen,scope};
}

test("legacy full reads preserve all tallies and never request a paging endpoint",async()=>{
  const legacy={reactions:rows(0,70),reaction_overflow:38};
  for(const paged of [false,true]){
    const {controller:c}=setup(()=>{throw new Error("unexpected request")},legacy,paged);
    assert.equal(c.view.reactions.length,70);
    assert.equal(c.view.paged,false);
    await c.loadMore();await c.refresh();
    assert.equal(c.view.reactions.length,70);
  }
});

test("distinct pages append only after an explicit request, at most one pending",async()=>{
  const waiting=deferred(), calls=[];
  const {controller:c}=setup((scope,offset,signal)=>{
    calls.push({kind:scope.target.kind,id:scope.messageId,offset,signal});
    return offset===32?waiting.promise:Promise.resolve(page(64,70,70));
  });
  assert.equal(c.view.reactions.length,32);
  assert.equal(calls.length,0);
  const p=c.loadMore();
  await c.loadMore();
  assert.equal(calls.length,1);
  waiting.resolve(page(32,64,70));
  await p;
  assert.equal(c.view.reactions.length,64);
  assert.equal(c.view.remaining,6);
  c.acceptInitial(page(0,32,70),true);
  assert.equal(c.view.reactions.length,64); // unchanged live poll doesn't flicker
  await c.loadMore();
  assert.deepEqual(c.view.reactions,rows(0,70));
  assert.equal(c.view.nextOffset,null);
  await c.loadMore();
  assert.deepEqual(calls.map(c=>c.offset),[32,64]);
});

test("a changed first snapshot fences old in-flight continuation",async()=>{
  const late=deferred();let request;
  const {controller:c}=setup((_,__,signal)=>{request=signal;return late.promise;});
  const p=c.loadMore();
  c.acceptInitial(page(0,32,68),true);
  assert.equal(request.aborted,true);
  late.resolve(page(32,64,70));await p;
  assert.equal(c.view.reactions.length,32);
  assert.equal(c.view.remaining,36);
});

test("scope disappearance, even with reused IDs, discards delayed pages",async()=>{
  const late=deferred();let request;
  const a=setup((_,__,signal)=>{request=signal;return late.promise;});
  const pending=a.controller.loadMore();
  a.lifetime.abort();
  const next=setup(async()=>page(32,64,70),page(0,32,70),true,"dm");
  late.resolve(page(32,64,70));await pending;
  assert.equal(request.aborted,true);
  assert.equal(a.controller.view.status,"closed");
  assert.deepEqual(a.controller.view.reactions,[]);
  assert.equal(next.controller.view.reactions.length,32);
});

test("empty, changed-count and overlapping continuations require explicit refresh",async()=>{
  const bad=[
    page(32,32,32),page(32,64,69),
    {reactions:rows(31,63),reaction_overflow:6,reaction_next_offset:64},
  ];
  for(const stale of bad){
    const calls=[];
    const {controller:c}=setup(async (_,offset)=>{calls.push(offset);return offset===32?stale:page(0,30,30)});
    await c.loadMore();
    assert.equal(c.view.status,"stale");
    assert.equal(c.view.reactions.length,32);
    await c.loadMore();assert.deepEqual(calls,[32]);
    await c.refresh();
    assert.deepEqual(calls,[32,0]);
    assert.equal(c.view.reactions.length,30);
    assert.equal(c.view.status,"ready");
  }
});

test("authorization loss clears prefix and tail, and old polling data cannot revive it",async()=>{
  const {controller:c}=setup(async()=>{throw Object.assign(new Error("denied"),{status:403});});
  await c.loadMore();
  assert.equal(c.view.status,"unavailable");
  assert.deepEqual(c.view.reactions,[]);
  c.acceptInitial(page(0,32,70),true);
  assert.deepEqual(c.view.reactions,[]);
  await c.refresh();
  assert.equal(c.view.status,"unavailable");
});

test("ordinary tail network errors allow explicit retry, not automatic requests",async()=>{
  let attempts=0;
  const {controller:c}=setup(async()=>{if(++attempts===1)throw new Error("offline");return page(32,64,70);});
  await c.loadMore();assert.equal(c.view.status,"error");assert.equal(attempts,1);
  await c.loadMore();assert.equal(attempts,2);assert.equal(c.view.reactions.length,64);
});

test("a deliberate mutation invalidates old tail and refreshes first page only",async()=>{
  const waiting=deferred();let signal;
  const {controller:c}=setup(async(_,offset,s)=>{if(offset===0)return page(0,31,31);signal=s;return waiting.promise;});
  const p=c.loadMore();
  c.invalidateAfterMutation();
  assert.equal(signal.aborted,true);
  waiting.resolve(page(32,64,70));await p;
  assert.equal(c.view.status,"stale");
  await c.refresh();
  assert.equal(c.view.reactions.length,31);
  assert.equal(c.view.nextOffset,null);
});

test("non-BINARY ordering and malformed cursor are rejected rather than accepted as completed",async()=>{
  const first=rows(0,30);
  first.push({emoji:"\uE000",count:1,mine:false},{emoji:"\u{10000}",count:1,mine:true});
  const {controller:c}=setup(async()=>({reactions:[],reaction_overflow:0,reaction_next_offset:32}),
    {reactions:first,reaction_overflow:1,reaction_next_offset:32});
  assert.equal(c.view.status,"ready"); // UTF8 BINARY differs from UTF16 ordering
  await c.loadMore();
  assert.equal(c.view.status,"stale");
  assert.equal(c.view.reactions.length,32);
});

test("paged capability comes from actual cursor/count metadata, old full reads stay usable",()=>{
  const legacy={reactions:rows(0,70),reaction_overflow:38};
  assert.equal(usesReactionPages(legacy),false);
  assert.equal(usesReactionPages({reactions:rows(0,1),reaction_overflow:0}),false);
  assert.equal(usesReactionPages(page(0,32,70)),true);
  assert.equal(usesReactionPages(page(0,0,0)),true);
  assert.equal(usesReactionPages({reactions:rows(0,32),reaction_overflow:38}),true); // malformed truncated response: refresh
  assert.equal(sameReactionSnapshot(page(0,32,70),page(0,32,71)),false);
  assert.equal(sameReactionSnapshot(page(0,32,70),page(0,32,70)),true);
  assert.equal(sameReactionSnapshot(page(0,32,70),{...page(0,32,70),reaction_next_offset:31}),false);
  assert.equal(sameReactionSnapshot({reactions:[{emoji:"a1",count:1,mine:false}]},{reactions:[{emoji:"a",count:11,mine:false}]}),false);
});

test("a valid prefix recurring after a malformed snapshot recovers without a manual fetch",()=>{
  const original=page(0,32,70);
  const {controller:c}=setup(()=>{throw new Error("unexpected fetch")},original);
  c.acceptInitial({...original,reactions:[{emoji:"bad",count:-1,mine:false}]},true);
  assert.equal(c.view.status,"stale");
  assert.deepEqual(c.view.reactions,[]);
  c.acceptInitial(page(0,32,70),true);
  assert.equal(c.view.status,"ready");
  assert.deepEqual(c.view.reactions,original.reactions);
  assert.equal(c.view.remaining,38);
  assert.equal(c.view.nextOffset,32);
});
