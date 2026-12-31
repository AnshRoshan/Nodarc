import assert from "node:assert/strict";
import test from "node:test";
import { MAX_VIEWED_BATCH, createViewedAttemptBudget, groupViewedScope, incomingViewedIds, ownViewedIds,
  receiptCount, receiptPreference, viewedCountLabel, viewedIntersection } from "../src/chatViewedReceipts.ts";

test("only exact group and organization chat IDs are admitted; personal and DM never report", () => {
  assert.equal(groupViewedScope("group","group",1),1);
  assert.equal(groupViewedScope("group","org",2),2);
  for (const [kind,scope,id] of [
    ["dm","group",1], ["group","personal",1], ["group",null,1], ["group","org",0],
    ["group","org",-1], ["group","org","1"], ["group","org",1.5], ["group","org",Number.MAX_SAFE_INTEGER+1],
  ]) assert.equal(groupViewedScope(kind,scope,id),null);
});

test("preference and counts are verified rather than inferred from delivery or presence",()=>{
  assert.deepEqual(receiptPreference({enabled:false,available:true}),{enabled:false,available:true});
  assert.deepEqual(receiptPreference({enabled:true,available:true}),{enabled:true,available:true});
  assert.deepEqual(receiptPreference({enabled:false,available:false}),{enabled:false,available:false});
  for(const bad of [null,{}, {enabled:"false",available:true}, {enabled:0,available:true}, {enabled:true}, {enabled:true,available:false}]) assert.equal(receiptPreference(bad),null);
  assert.deepEqual(receiptCount({message_id:7,reported_viewers:2},7),{message_id:7,reported_viewers:2});
  for(const bad of [null,{}, {message_id:"7",reported_viewers:1}, {message_id:8,reported_viewers:1},
    {message_id:7,reported_viewers:-1}, {message_id:7,reported_viewers:NaN},
    {message_id:7,reported_viewers:1.5}, {message_id:7,reported_viewers:"1"},
  ]) assert.equal(receiptCount(bad,7),null);
  assert.match(viewedCountLabel({message_id:7,reported_viewers:2}),/among people who share receipts/);
  assert.equal(viewedCountLabel({message_id:7,reported_viewers:0}),"No reported views among people sharing receipts");
  assert.equal(viewedCountLabel({message_id:7,reported_viewers:2}),"Viewed by 2 (among people who share receipts)");
  assert.equal(viewedCountLabel({message_id:7,reported_viewers:2},true),"Viewed by 2 (among people who share receipts) · may include views before edits");
  assert.equal(viewedCountLabel({message_id:7,reported_viewers:0},true),"No reported views among people sharing receipts");
});

test("admitted receipt batches contain only observed incoming IDs, cap 32, and consume attempts before I/O",()=>{
  const rows = [{id:1,email:"self"},{id:2,email:"peer"},{id:3,email:""},{id:"4",email:"peer"},{id:-1,email:"peer"}];
  const admitted = incomingViewedIds(rows,"self");
  assert.deepEqual([...admitted],[2]);
  assert.deepEqual([...ownViewedIds(rows,"self")],[1]);
  assert.equal(incomingViewedIds(rows,"").size,0);
  assert.equal(ownViewedIds(rows,"").size,0);
  const attempts = createViewedAttemptBudget();
  assert.deepEqual(attempts.take([999,1,2,2,3,4],admitted),[2]);
  // Even an uncertain response cannot trigger an automatic replay.
  assert.deepEqual(attempts.take([2],admitted),[]);
  assert.equal(attempts.available(2),false);
  const many = Array.from({length:1200},(_,index)=>index+10);
  const all = new Set(many);
  const batch = createViewedAttemptBudget();
  assert.deepEqual(batch.take(many,all),many.slice(0,MAX_VIEWED_BATCH));
  let total = MAX_VIEWED_BATCH;
  for(let i=0;i<40;i++) total += batch.take(many,all).length;
  assert.equal(total,1024);
  assert.equal(batch.available(1210),false);
});

test("only substantial individual row intersection with pane and viewport is eligible",()=>{
  const pane={top:100,left:10,bottom:600,right:390};
  const viewport={top:0,left:0,bottom:450,right:400};
  assert.deepEqual(viewedIntersection({top:150,bottom:250,left:20,right:380},pane,viewport),
    {top:150,bottom:250,left:20,right:380});
  assert.equal(viewedIntersection({top:440,bottom:540,left:20,right:380},pane,viewport),null);
  assert.equal(viewedIntersection({top:40,bottom:100,left:20,right:380},pane,viewport),null);
  assert.equal(viewedIntersection({top:160,bottom:200,left:-120,right:20},pane,viewport),null);
  assert.equal(viewedIntersection({top:160,bottom:160,left:20,right:380},pane,viewport),null);
  assert.equal(viewedIntersection({top:NaN,bottom:200,left:20,right:380},pane,viewport),null);
  // A long message can be observed without ever containing its whole height.
  assert.deepEqual(viewedIntersection({top:0,bottom:1300,left:20,right:380},pane,viewport),
    {top:100,bottom:450,left:20,right:380});
});
