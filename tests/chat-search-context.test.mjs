import assert from "node:assert/strict";
import test from "node:test";
import { ChatSearchContext, SEARCH_CONTEXT_LIMIT } from "../src/chatSearchContext.ts";

function page(...rows) { return {messages: rows.map(id => typeof id === "number" ? row(id) : id)}; }
function row(id, body = "Fixture text") {
  return {id, author:"Fixture member", body, email:"omitted@example.invalid", reactions:[], poll: {}, created_at:1};
}
function fixture(fetch) {
  const lifetime = new AbortController(), calls = [], updates = [];
  let admitted = [{id:8},{id:22}], current = true;
  const context = new ChatSearchContext({signal:lifetime.signal,isCurrent:()=>current},
    () => admitted, (before,limit,signal) => {
      calls.push({before,limit,signal});
      return fetch(before,limit,signal);
    }, view=>updates.push(view));
  return {context,calls,updates,lifetime,setHits(ids){admitted=ids.map(id=>({id}));context.reconcile();},leave(){current=false;lifetime.abort();}};
}
test("context is explicit, bound to an admitted result and returns a limited plain-text projection", async()=>{
  const f=fixture(async()=>page(row(5),row(8,"<img src=x>😄".repeat(500))));
  for(const id of [0,-1,1.5,7,Number.MAX_SAFE_INTEGER]) assert.equal(await f.context.open(id),false);
  assert.equal(f.calls.length,0);
  assert.equal(await f.context.open(8),true);
  assert.deepEqual([f.calls[0].before,f.calls[0].limit],[9,SEARCH_CONTEXT_LIMIT]);
  assert.equal(f.context.current.status,"ready");
  assert.deepEqual(Object.keys(f.context.current.rows[0]),["id","author","body","shortened"]);
  assert.equal(f.context.current.rows[1].shortened,true);
  assert.equal(Array.from(f.context.current.rows[1].body).length,2000);
  const copy=f.context.current.rows[0];copy.body="not authority";
  assert.notEqual(f.context.current.rows[0].body,copy.body);
});
test("missing or deleted match returns no surrounding rows; malformed, future or over-limit rows fail closed", async()=>{
  const missing=fixture(async()=>page(3,5,7));
  assert.equal(await missing.context.open(8),false);
  assert.deepEqual(missing.context.current,{status:"missing",hit:8,rows:[]});
  for(const value of [null,page(5,9),page(6,5,8),page(5,5,8),page({id:8,author:"a",body:{}}),{messages:Array.from({length:11},()=>row(8))}]){
    const f=fixture(async()=>value);
    assert.equal(await f.context.open(8),false);
    assert.deepEqual(f.context.current,{status:"error",hit:8,rows:[]});
  }
});
test("repeat click is single-flight; selecting another match aborts and rejects the earlier late result",async()=>{
  const resolvers=[];
  const f=fixture(()=>new Promise(resolve=>resolvers.push(resolve)));
  const old=f.context.open(8);
  assert.equal(await f.context.open(8),false);
  const next=f.context.open(22);
  assert.equal(f.calls[0].signal.aborted,true);
  resolvers[0](page(5,8));assert.equal(await old,false);
  resolvers[1](page(20,22));assert.equal(await next,true);
  assert.deepEqual(f.context.current.rows.map(row=>row.id),[20,22]);
});
test("new search, close and scope abort remove all prior context and fence pending reads", async()=>{
  const resolvers=[];
  const f=fixture(()=>new Promise(resolve=>resolvers.push(resolve)));
  const pending=f.context.open(8);f.setHits([]);
  assert.equal(f.calls[0].signal.aborted,true);
  f.setHits([8]);resolvers[0](page(5,8));assert.equal(await pending,false);
  assert.deepEqual(f.context.current,{status:"idle",hit:null,rows:[]});
  const later=f.context.open(8);resolvers[1](page(8));assert.equal(await later,true);
  f.context.clear();assert.deepEqual(f.context.current.rows,[]);
  const leaving=f.context.open(8);f.leave();resolvers[2](page(8));assert.equal(await leaving,false);
  assert.deepEqual(f.context.current,{status:"closed",hit:null,rows:[]});
});
test("transient error allows explicit retry; recognized authorization denial requires a new conversation", async()=>{
  const f=fixture(async()=>{throw Object.assign(new Error("offline"),{status:503})});
  assert.equal(await f.context.open(8),false);
  assert.equal(f.context.current.status,"error");
  await f.context.open(8);assert.equal(f.calls.length,2);
  for(const status of [401,403,404]){
    const denied=fixture(async()=>{throw Object.assign(new Error("secret"),{status})});
    assert.equal(await denied.context.open(8),false);
    assert.deepEqual(denied.context.current,{status:"denied",hit:null,rows:[]});
    denied.context.clear();assert.equal(await denied.context.open(22),false);
    assert.equal(denied.calls.length,1);
  }
});
