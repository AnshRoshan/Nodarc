import assert from "node:assert/strict";
import test from "node:test";
import { readBinaryPreview, BinaryPreviewError, BINARY_PREVIEW_BYTES } from "../src/binaryPreviewReader.ts";

const pdf=new TextEncoder().encode("%PDF-1.7");
const docx=Uint8Array.of(0x50,0x4b,3,4,1,2);
const problem=value=>error=>error instanceof BinaryPreviewError&&error.problem===value;
function streamResponse(chunks,{mime="application/octet-stream",status=200,length,hold=false}={}) {
  let cancelled=false,reads=0;
  const response=new Response(new ReadableStream({
    pull(controller) {
      if (reads<chunks.length) controller.enqueue(chunks[reads++]);
      else if (!hold) controller.close();
      else return new Promise(()=>{});
    },
    cancel(){cancelled=true},
  }),{status,headers:{"content-type":mime,...(length===undefined?{}:{"content-length":String(length)})}});
  return {response,cancelled:()=>cancelled,reads:()=>reads};
}
const signal=()=>new AbortController().signal;

test("the source budget matches normal 32 MiB uploads and exact-limit responses succeed",async()=>{
  assert.equal(BINARY_PREVIEW_BYTES,32*1024*1024);
  const r=streamResponse([pdf.slice(0,2),new Uint8Array(0),pdf.slice(2)],{mime:"Application/PDF; charset=binary"});
  assert.deepEqual(new Uint8Array(await readBinaryPreview(r.response,"pdf",signal(),pdf.length)),pdf);
  assert.deepEqual(new Uint8Array(await readBinaryPreview(new Response(docx,{headers:{"content-type":"application/octet-stream"}}),"word",signal(),docx.length)),docx);
  const prefixed=Uint8Array.from([0,0,...pdf]);
  assert.deepEqual(new Uint8Array(await readBinaryPreview(new Response(prefixed,{headers:{"content-type":"application/octet-stream"}}),"pdf",signal(),prefixed.length)),prefixed);
});

test("deny status, wrong MIME and wrong basic file signature fail closed",async()=>{
  for(const status of [401,403,404,503]){
    const r=streamResponse([pdf],{status,hold:true});
    await assert.rejects(()=>readBinaryPreview(r.response,"pdf",signal()),problem(status===503?"failed":"unavailable"));
    assert.ok(r.cancelled());
  }
  const html=streamResponse([pdf],{mime:"text/html",hold:true});
  await assert.rejects(()=>readBinaryPreview(html.response,"pdf",signal()),problem("format"));
  assert.ok(html.cancelled());
  await assert.rejects(()=>readBinaryPreview(new Response(docx,{headers:{"content-type":"application/octet-stream"}}),"pdf",signal()),problem("format"));
  await assert.rejects(()=>readBinaryPreview(new Response(pdf,{headers:{"content-type":"application/octet-stream"}}),"word",signal()),problem("format"));
});

test("both declared and streamed overflow cancel without returning partial bytes",async()=>{
  const declared=streamResponse([pdf],{length:20,hold:true});
  await assert.rejects(()=>readBinaryPreview(declared.response,"pdf",signal(),pdf.length),problem("too-large"));
  assert.ok(declared.cancelled());
  const actual=streamResponse([pdf,Uint8Array.of(1)],{length:pdf.length,hold:true});
  await assert.rejects(()=>readBinaryPreview(actual.response,"pdf",signal(),pdf.length),problem("too-large"));
  assert.ok(actual.cancelled());
});

test("abort cancels a pending body read even if the fixture ignores fetch abort",async()=>{
  const aborted=new AbortController();aborted.abort();
  const r=streamResponse([pdf],{hold:true});
  await assert.rejects(()=>readBinaryPreview(r.response,"pdf",aborted.signal),{name:"AbortError"});assert.ok(r.cancelled());
  const active=new AbortController();
  const pending=streamResponse([pdf],{hold:true});
  const read=readBinaryPreview(pending.response,"pdf",active.signal);
  await new Promise(r=>setImmediate(r));
  active.abort();
  await assert.rejects(()=>read,{name:"AbortError"});
  assert.ok(pending.cancelled());
});
