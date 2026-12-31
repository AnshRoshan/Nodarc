import test from "node:test";
import assert from "node:assert/strict";
import { OWNER_ARCHIVE_UPLOAD_LIMIT, archiveSelectionProblem, canReviewArchiveRestore, OwnerArchiveRestoreVisit, requestOwnerArchiveRestore } from "../src/ownerArchiveRestore.ts";

const file = new File([new Uint8Array([1, 2, 3])], "fictional-archive.zip");
const success = () => Response.json({ok:true});

test("selection checks compressed size metadata, not ZIP validity, at the exact existing upload ceiling", () => {
  assert.equal(OWNER_ARCHIVE_UPLOAD_LIMIT, 268435456);
  assert.equal(archiveSelectionProblem(file), null);
  assert.equal(archiveSelectionProblem({size:OWNER_ARCHIVE_UPLOAD_LIMIT}), null);
  assert.match(archiveSelectionProblem({size:OWNER_ARCHIVE_UPLOAD_LIMIT+1}), /256 MiB/);
  for (const size of [0, -1, NaN, 1.5, Infinity]) assert.match(archiveSelectionProblem({size}), /nonempty/);
  assert.equal(archiveSelectionProblem({size:1,arrayBuffer(){throw Error("Must not inspect content")}}), null);
});

test("the existing authenticated POST and selected file are unchanged, only exact positive acknowledgement confirms", async () => {
  const calls=[];
  await requestOwnerArchiveRestore(file, async (url, options) => {calls.push({url,options}); return success();});
  assert.deepEqual(calls, [{url:"/api/admin/import-all",options:{method:"POST",credentials:"include",redirect:"error",headers:{"Content-Type":"application/zip"},body:file}}]);
  for (const wrong of [null, [], {}, {ok:false}, {ok:"true"}, {result:"ok"}, {ok:true,error:"unexpected"}]) {
    await assert.rejects(() => requestOwnerArchiveRestore(file, async () => Response.json(wrong)), /acknowledgement missing/);
  }
  await assert.rejects(() => requestOwnerArchiveRestore(file, async () => new Response("not json",{headers:{"Content-Type":"application/json"}})), /acknowledgement missing/);
  await assert.rejects(() => requestOwnerArchiveRestore(file, async () => new Response('{"ok":true}',{headers:{"Content-Type":"text/plain"}})), /acknowledgement missing/);
  const redirected=success();Object.defineProperty(redirected,"redirected",{value:true});
  await assert.rejects(() => requestOwnerArchiveRestore(file, async () => redirected), /acknowledgement missing/);
  await assert.rejects(() => requestOwnerArchiveRestore(file, async () => Response.json({ok:true},{status:202})), /acknowledgement missing/);
});

test("invalid selections are never dispatched even if submitted directly", async () => {
  let calls=0;
  const visit=new OwnerArchiveRestoreVisit();
  const empty = new File([], "empty.zip");
  assert.equal((await visit.submit(empty,async()=>{calls++;})).kind,"rejected");
  await assert.rejects(() => requestOwnerArchiveRestore({size:OWNER_ARCHIVE_UPLOAD_LIMIT+1},async()=>{calls++; return success();}), /256 MiB/);
  assert.equal(calls,0);
});

test("one confirmed request starts synchronously and no second request runs during or after its acknowledgement", async () => {
  const visit=new OwnerArchiveRestoreVisit();
  let calls=0, resolve;
  const dispatch=async item=>{calls++;assert.equal(item,file);await new Promise(r=>{resolve=r;});};
  const first=visit.submit(file,dispatch);
  assert.equal(visit.state.kind,"pending");
  assert.equal(canReviewArchiveRestore(visit.state),false);
  assert.equal(await visit.submit(file,dispatch),null);
  assert.equal(calls,1);
  resolve();assert.equal((await first).kind,"confirmed");
  assert.equal(await visit.submit(file,dispatch),null);
  assert.equal(calls,1);
});

test("only source-confirmed pre-replacement refusal permits a new deliberate submission, never automatic replay", async () => {
  const cases=[
    [400,"not a valid export archive","The file is not a recognized export ZIP."],
    [400,"missing manifest.json","The server could not read the archive manifest."],
    [400,"unrecognized or incomplete export format","The server did not recognize a complete supported export format."],
    [400,"organization archive names no organization","The organization archive does not identify an organization."],
    [401,"unauthorized","The owner session was refused. Sign in again before reviewing a restore."],
    [403,"forbidden","The server refused permission to restore this instance."],
    [409,"this archive holds one organization and a restore replaces everything; this instance also holds 1 — export the whole instance instead (Invented team (#2))","A single-organization archive cannot be restored beside other organizations. Review a whole-instance backup or an isolated restore instead."],
  ];
  for (const [status,error,message] of cases) {
    const visit=new OwnerArchiveRestoreVisit();let calls=0;
    const result=await visit.submit(file,item=>requestOwnerArchiveRestore(item,async()=>{calls++;return Response.json({error},{status});}));
    assert.deepEqual(result,{kind:"rejected",message});
    assert.equal(canReviewArchiveRestore(result),true);assert.equal(calls,1);
    assert.equal((await visit.submit(file,item=>requestOwnerArchiveRestore(item,async()=>{calls++;return success();}))).kind,"confirmed");
    assert.equal(calls,2);
  }
});

async function verifyUncertain(reply) {
  const visit=new OwnerArchiveRestoreVisit();let calls=0;
  const dispatch=item=>requestOwnerArchiveRestore(item,async()=>{calls++;return reply();});
  assert.deepEqual(await visit.submit(file,dispatch),{kind:"uncertain"});
  assert.equal(canReviewArchiveRestore(visit.state),false);
  assert.equal(await visit.submit(file,dispatch),null);assert.equal(calls,1);
}

test("a generic 400 may be reported after commit: no refusal message, no unlock, no retry", async () => {
  for (const [status,error] of [[400,"import failed; nothing changed"],[400,"Archive refused"],[401,"unknown"],[403,"unauthorized"],[409,"conflict"],[411,"length required"],[413,"payload too large"]]) {
    await verifyUncertain(async()=>Response.json({error},{status}));
  }
});

test("malformed, truncated, unexpected or non-JSON replies cannot confirm success or pre-replacement refusal", async () => {
  const json={"Content-Type":"application/json"};
  for (const reply of [
    async()=>new Response('{"ok":tr',{status:200,headers:json}),
    async()=>new Response('{"error":"not a valid export archive"',{status:400,headers:json}),
    async()=>new Response('',{status:403}),
    async()=>Response.json({error:"not a valid export archive",other:true},{status:400}),
    async()=>Response.json({ok:true,error:"contradictory"},{status:200}),
    async()=>new Response('{"error":"not a valid export archive"}',{status:400,headers:{"Content-Type":"text/plain"}}),
  ]) await verifyUncertain(reply);
});

test("network loss, server error and interrupted acknowledgement stay unconfirmed and locked for this visit", async () => {
  for (const reply of [async()=>{throw Error("response lost");},async()=>Response.json({ok:false}),async()=>new Response("",{status:502}),async()=>Response.json({error:"unavailable"},{status:503}),async()=>new Response(new ReadableStream({start(controller){controller.error(Error("body interrupted"));}}),{headers:{"Content-Type":"application/json"}})]) await verifyUncertain(reply);
});


test("redirects are refused by fetch before it can repeat a POST, and a rejected redirect stays unconfirmed", async () => {
  const visit=new OwnerArchiveRestoreVisit();let calls=0;
  const dispatch=item=>requestOwnerArchiveRestore(item,async(url,opts)=>{
    calls++;assert.equal(url,"/api/admin/import-all");assert.equal(opts.redirect,"error");
    throw new TypeError("redirect refused");
  });
  assert.deepEqual(await visit.submit(file,dispatch),{kind:"uncertain"});
  assert.equal(await visit.submit(file,dispatch),null);assert.equal(calls,1);
});
