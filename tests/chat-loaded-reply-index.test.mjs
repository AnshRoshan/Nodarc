import test from "node:test";
import assert from "node:assert/strict";
import { loadedReplyBranches, loadedReplyTargetRow, LOADED_REPLY_LIMIT } from "../src/chatLoadedReplyIndex.ts";
const row=(id,parent,extra={})=>({id,reply_to:parent,author:"Member",created_at:id,email:"private@example.invalid",body:"never duplicate body",...extra});
const target=(root,id,parent)=>({root,id,parent});
test("uses only unique loaded earlier edges, separates connected branches, and projects no bodies or email",()=>{
  const rows=[row(15,2),row(14,null),row(13,11),row(12,10),row(11,10),row(10,null),row(16,999),row(17,17),
    row(21,20),row(20,null),row(22,20),row(22,21),row(23,22),row(24,1.5),row(25,20,{author:null})];
  const result=loadedReplyBranches(rows);
  assert.equal(result.total,2);
  assert.deepEqual(result.branches.map(b=>b.root),[20,10]);
  assert.deepEqual(result.branches[1].rows.map(r=>[r.id,r.parent,r.directReplies]),[[10,null,2],[11,10,1],[12,10,0],[13,11,0]]);
  assert.deepEqual(result.branches[0].rows.map(r=>r.id),[20,21]);
  assert.equal(result.branches[1].count,4);
  assert.doesNotMatch(JSON.stringify(result),/never duplicate body|private@example/);
});
test("an orphan can be the first loaded node of a connected branch without exposing its unavailable parent",()=>{
  const result=loadedReplyBranches([row(5,1),row(6,5),row(7,99)]);
  assert.equal(result.total,1);
  assert.deepEqual(result.branches[0].rows.map(r=>[r.id,r.parent]),[[5,null],[6,5]]);
});
test("branch and row limits preserve accurate loaded counts and retained parent links",()=>{
  const rows=Array.from({length:70},(_,i)=>row(i+1,i===0?null:i));
  for(let i=100;i<100+60*2;i+=2)rows.push(row(i,null),row(i+1,i));
  const result=loadedReplyBranches(rows);
  assert.equal(result.total,61);
  assert.equal(result.branches.length,LOADED_REPLY_LIMIT);
  assert.equal(result.branches[0].root,218);
  const chain=loadedReplyBranches(rows.slice(0,70)).branches[0];
  assert.equal(chain.count,70);
  assert.equal(chain.rows.length,LOADED_REPLY_LIMIT);
  assert.equal(chain.rows.at(-1).id,50);
  assert.equal(chain.rows.at(-1).directReplies,1);
});
test("target validation refuses stale edges, removed roots, ambiguous rows and unknown IDs",()=>{
  const node={}, timeline={querySelectorAll:s=>s==='[data-chat-row="3"]'?[node]:[]};
  const rows=[row(1,null),row(2,1),row(3,2)];
  assert.equal(loadedReplyTargetRow(timeline,rows,target(1,3,2)),node);
  assert.equal(loadedReplyTargetRow(timeline,[row(1,null),row(2,1),row(3,1)],target(1,3,2)),null);
  assert.equal(loadedReplyTargetRow(timeline,rows.slice(1),target(1,3,2)),null);
  assert.equal(loadedReplyTargetRow(timeline,rows,target(1,3,3)),null);
  assert.equal(loadedReplyTargetRow({querySelectorAll:()=>[node,node]},rows,target(1,3,2)),null);
  assert.equal(loadedReplyTargetRow(null,rows,target(1,3,2)),null);
});
test("selected loaded branch pages are bounded and retain actual cross-page parent IDs",()=>{
  const rows=Array.from({length:70},(_,i)=>row(i+1,i===0?null:i));
  rows.push(row(100,null),row(101,100));
  const first=loadedReplyBranches(rows).branches.find(b=>b.root===1);
  const selected=loadedReplyBranches(rows,{root:1,page:1});
  const later=selected.branches.find(b=>b.root===1);
  assert.equal(first.rows.length,50);
  assert.equal(later.count,70);assert.equal(later.rows.length,20);
  assert.deepEqual(later.rows.map(r=>r.id),Array.from({length:20},(_,i)=>i+51));
  assert.equal(later.rows[0].parent,50);
  assert.equal(selected.branches.find(b=>b.root===100).rows.length,2);
  assert.doesNotMatch(JSON.stringify(selected),/never duplicate body|private@example/);
  // If the live snapshot shrinks, the selected display clamps to a remaining page.
  assert.equal(loadedReplyBranches(rows.slice(0,40),{root:1,page:1}).branches[0].rows.length,40);
});
test("later-page jumps revalidate the current page and exact immutable edge",()=>{
  const rows=Array.from({length:70},(_,i)=>row(i+1,i===0?null:i));
  const node={}, timeline={querySelectorAll:s=>s==='[data-chat-row="65"]'?[node]:[]};
  const later={root:1,id:65,parent:64,page:1};
  assert.equal(loadedReplyTargetRow(timeline,rows,later),node);
  for(const t of [{...later,page:0},{...later,page:2},{...later,page:-1},{...later,page:1.5},{...later,page:null},{...later,parent:63}])
    assert.equal(loadedReplyTargetRow(timeline,rows,t),null);
  assert.equal(loadedReplyTargetRow(timeline,rows.slice(0,49),later),null);
  assert.equal(loadedReplyTargetRow({querySelectorAll:()=>[node,node]},rows,later),null);
});
