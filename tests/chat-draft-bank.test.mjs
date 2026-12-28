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
