import test from "node:test";
import assert from "node:assert/strict";
import { serializeEditedWorkbook, workbookCopyName } from "../src/spreadsheetSerialization.ts";

function controlledWorker(t) {
  const instances=[];
  class Worker {
    terminated=0;
    constructor(url, options) { this.url=url; this.options=options; instances.push(this); }
    postMessage(message, transfers) {
      this.message=structuredClone(message,{transfer:transfers});
      this.transfer=transfers[0];
    }
    terminate() { this.terminated++; }
    reply(data) { this.onmessage?.({data}); }
  }
  const original = globalThis.Worker;
  globalThis.Worker=Worker;
  t.after(() => { globalThis.Worker=original; });
  return instances;
}
// Node may not define a Worker global; install the same controlled browser
// surface for these serializer lifecycle tests.
if (!("Worker" in globalThis)) globalThis.Worker=class {};

test("serialization clones source and snapshots edits and structural ops", async t=>{
  const [buf,edits,ops]=[Uint8Array.from([1,2,3]).buffer,{Budget:{"2:4":"00127","3:4":"45"}},{Budget:[{type:"insertRow",index:1}]}];
  const workers=controlledWorker(t);
  const pending=serializeEditedWorkbook(buf,edits,ops,"xlsx");
  const w=workers[0];
  assert.equal(w.options.type,"module");
  assert.deepEqual([...new Uint8Array(buf)],[1,2,3]);
  assert.equal(w.transfer.byteLength,0);
  assert.deepEqual([...new Uint8Array(w.message.buf)],[1,2,3]);
  assert.deepEqual(w.message.edits,{Budget:[{row:2,col:4,value:"00127"},{row:3,col:4,value:45}]});
  edits.Budget["2:4"]="later"; ops.Budget[0].index=8;
  assert.equal(w.message.edits.Budget[0].value,"00127"); assert.equal(w.message.ops.Budget[0].index,1);
  const result={ok:true,buf:Uint8Array.from([4]).buffer,sheets:[],omittedSheets:0,hasFormulas:false};
  w.reply(result); assert.equal(await pending,result); assert.equal(w.terminated,1);
  assert.deepEqual([...new Uint8Array(buf)],[1,2,3]);
});

test("a pre-aborted request never prepares a worker; a mid-flight abort disposes it and rejects", async t=>{
  const workers=controlledWorker(t);
  const first=new AbortController(); first.abort();
  await assert.rejects(serializeEditedWorkbook(new ArrayBuffer(2),{},{},"xls",first.signal),{name:"AbortError"});
  assert.equal(workers.length,0);
  const next=new AbortController();
  const pending=serializeEditedWorkbook(new ArrayBuffer(2),{},{},"xls",next.signal);
  const w=workers[0];
  next.abort();
  // Even a result that arrives after the visit ends cannot resolve the copy.
  w.reply({ok:true,buf:new ArrayBuffer(1)});
  await assert.rejects(pending,{name:"AbortError"});
  assert.equal(w.terminated,1);
});

test("guarded worker rejection propagates without continuing or retaining a worker", async t=>{
  const workers=controlledWorker(t);
  const pending=serializeEditedWorkbook(new ArrayBuffer(2),{},{},"xlsx");
  workers[0].reply({ok:false,error:"Formula guard"});
  await assert.rejects(pending,/Formula guard/); assert.equal(workers[0].terminated,1);
});

test("the separate copy filename uses the actual output format",()=>{
  assert.equal(workbookCopyName("Budget.xlsx","xlsx"),"Budget-unsaved-copy.xlsx");
  assert.equal(workbookCopyName("Q3-ledger.bin","xls"),"Q3-ledger-unsaved-copy.xls");
  assert.equal(workbookCopyName("Quarter","csv"),"Quarter-unsaved-copy.csv");
});
