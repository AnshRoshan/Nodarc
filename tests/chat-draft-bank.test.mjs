import test from "node:test";
import assert from "node:assert/strict";
import { ChatDraftBank, MAX_CHAT_DRAFTS, MAX_CHAT_DRAFT_BYTES } from "../src/chatDraftBank.ts";

const context={viewer:"user:7",orgId:3,account:"fixture-role"};
const group=id=>({kind:"group",id});
const dm=id=>({kind:"dm",id});
const scope=(target,c=context)=>({viewer:c.viewer,orgId:c.orgId,target});
function fixture(){const bank=new ChatDraftBank();bank.reconcile(context,()=>true);return bank;}

test("normal pane/group navigation saves exact text only in the same logical conversation",()=>{
  const b=fixture();
  const a=b.open(scope(group(1)));
  assert.equal(a.save(" line 1\n  line 2 "), "saved");a.close();
  const d=b.open(scope(dm(1)));
  assert.equal(d.read(),"");d.save("private peer text");d.close();
  const newer=b.open(scope(group(1)));
  assert.equal(newer.read()," line 1\n  line 2 ");
  assert.equal(a.save("late"),"inactive");
  assert.equal(a.read(),"");
  assert.equal(newer.read()," line 1\n  line 2 ");
  assert.equal(b.open(scope(dm(1))).read(),"private peer text");
});

test("new visits to the same IDs fence old writes, clears and closes",()=>{
  const b=fixture(),old=b.open(scope(group(2)));old.save("first");
  const current=b.open(scope(group(2)));
  old.clear();old.close();assert.equal(old.save("late"),"inactive");
  assert.equal(current.read(),"first");
  current.clear();assert.equal(current.read(),"");
});

test("roster revocation prunes drafts and stale leases even if IDs return later",()=>{
  const b=fixture();const a=b.open(scope(group(1)));a.save("hidden group");
  const d=b.open(scope(dm(1)));d.save("valid DM");
  assert.equal(a.save("old pane"),"inactive");
  b.reconcile(context,target=>target.kind==="dm");
  assert.equal(a.read(),"");assert.equal(a.save("late"),"inactive");
  assert.equal(b.open(scope(group(1))),null);
  b.reconcile(context,()=>true);
  assert.equal(d.read(),"valid DM");
  assert.equal(b.open(scope(group(1))).read(),"");
});

test("auth/identity/org transitions erase text and invalidate old leases",()=>{
  const b=fixture(),a=b.open(scope(group(1)));a.save("private");
  for(const newContext of [{...context,account:"other-role"},{...context,orgId:4},null,context]){
    b.reconcile(newContext,()=>true);
    assert.equal(a.read(),"");assert.equal(a.save("stale"),"inactive");
  }
  assert.equal(b.open(scope(group(1))).read(),"");
  const c=b.open(scope(group(1)));c.save("private again");b.purge();
  assert.equal(c.save("stale"),"inactive");
  assert.equal(b.open(scope(group(1))).read(),"");
});

test("bounded memory refuses an additional draft instead of evicting old text",()=>{
  const b=fixture();
  for(let n=1;n<=MAX_CHAT_DRAFTS;n++){const l=b.open(scope(group(n)));assert.equal(l.save(`draft ${n}`),"saved");l.close();}
  const additional=b.open(scope(group(MAX_CHAT_DRAFTS+1)));
  assert.equal(additional.save("won't fit"),"capacity");
  assert.equal(additional.read(),"");
  const first=b.open(scope(group(1)));assert.equal(first.read(),"draft 1");
  first.clear();
  const next=b.open(scope(group(MAX_CHAT_DRAFTS+1)));
  assert.equal(next.save("fits now"),"saved");
});

test("UTF-8 limit refuses oversized text and does not resurrect stale shorter drafts",()=>{
  const b=fixture(),l=b.open(scope(group(1)));
  assert.equal(l.save("short"),"saved");
  assert.equal(l.save("😀".repeat(MAX_CHAT_DRAFT_BYTES/4+1)),"too-large");
  assert.equal(l.read(),"");
  assert.equal(l.save("😀".repeat(MAX_CHAT_DRAFT_BYTES/4)),"saved");
  assert.equal(l.save(""),"empty");assert.equal(l.read(),"");
});

test("revoking a current admitted lease notifies the visible composer exactly once",()=>{
  const b=fixture();let revoked=0;
  const l=b.open(scope(group(1)),()=>revoked++);
  l.save("clear visible draft");
  b.revoke(group(1));b.purge();
  assert.equal(revoked,1);assert.equal(l.read(),"");
  const earlier=b.open(scope(group(1)),()=>{throw new Error("normal navigation must not revoke")});
  earlier.save("normal");
  const later=b.open(scope(dm(2)));earlier.close();
  assert.equal(later.save("new"),"saved");
});

test("presence publishes only boolean changes for the exact admitted row, never draft text",()=>{
  const b=fixture(),events=[];
  const {has,subscribe}=b.presence;
  const off=subscribe((...args)=>events.push([args,has(context,group(1)),has(context,dm(1))]));
  assert.equal(has(context,group(1)),false);
  assert.equal(b.open(scope(group(1))).save("first private text"),"saved");
  assert.deepEqual(events,[[[],true,false]]);
  const g=b.open(scope(group(1)));
  g.save("second private text");
  assert.equal(events.length,1,"editing an existing retained draft does not publish");
  const d=b.open(scope(dm(1)));d.save("separate private text");
  assert.deepEqual(events.at(-1),[[],true,true]);
  g.clear();g.close();assert.equal(events.length,2,"stale lease cannot clear a current row");
  d.clear();assert.deepEqual(events.at(-1),[[],true,false]);
  const again=b.open(scope(group(1)));again.clear();assert.deepEqual(events.at(-1),[[],false,false]);
  off();again.save("unsubscribe marker");
  assert.equal(events.length,4);
  assert.equal(JSON.stringify(events).includes("private text"),false);
  assert.equal(typeof has(context,group(1)),"boolean");
});

test("presence cannot cross account, organization, roster exclusion, purge or shell disposal",()=>{
  const b=fixture(),p=b.presence;
  const a=b.open(scope(group(1)));a.save("invited draft");
  const d=b.open(scope(dm(1)));d.save("peer draft");
  assert.equal(p.has(null,group(1)),false);
  for(const wrong of [{...context,viewer:"user:9"},{...context,orgId:9},{...context,account:"another account"}])
    assert.equal(p.has(wrong,group(1)),false);
  b.reconcile(context,t=>t.kind==="dm");
  assert.equal(p.has(context,group(1)),false);
  assert.equal(p.has(context,dm(1)),true);
  b.reconcile(context,()=>true);
  assert.equal(p.has(context,group(1)),false,"re-admitted row does not resurrect a revoked draft");
  b.revoke(dm(1));assert.equal(p.has(context,dm(1)),false);
  const old=b.open(scope(group(1)));old.save("old context");
  const next={...context,account:"new account"};
  b.reconcile(next,()=>true);
  assert.equal(old.save("stale"),"inactive");
  b.open(scope(group(1),next)).save("new context");
  assert.equal(p.has(context,group(1)),false);
  assert.equal(p.has(next,group(1)),true);
  b.purge();assert.equal(p.has(next,group(1)),false);
  b.open(scope(group(1),next)).save("new retained");
  b.dispose();assert.equal(p.has(next,group(1)),false);
});

test("presence reflects capacity and byte-limit refusal, empty saves and successful retry",()=>{
  const b=fixture(),p=b.presence;let updates=0;
  p.subscribe(()=>updates++);
  for(let n=1;n<=MAX_CHAT_DRAFTS;n++)b.open(scope(group(n))).save("draft");
  assert.equal(updates,MAX_CHAT_DRAFTS);
  const other=group(MAX_CHAT_DRAFTS+1),l=b.open(scope(other));
  assert.equal(l.save("can't retain"),"capacity");assert.equal(p.has(context,other),false);
  assert.equal(updates,MAX_CHAT_DRAFTS);
  const first=b.open(scope(group(1)));assert.equal(first.save("😀".repeat(MAX_CHAT_DRAFT_BYTES/4+1)),"too-large");
  assert.equal(p.has(context,group(1)),false);
  const retry=b.open(scope(other));assert.equal(retry.save("now fits"),"saved");
  assert.equal(p.has(context,other),true);
  assert.equal(retry.save(""),"empty");assert.equal(p.has(context,other),false);
  assert.equal(updates,MAX_CHAT_DRAFTS+3);
});
