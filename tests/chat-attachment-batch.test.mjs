import assert from "node:assert/strict";
import test from "node:test";
import { createChatAttachmentBatch } from "../src/chatAttachmentBatch.ts";

function deferred() {
  let resume, fail;
  const promise = new Promise((resolve, reject) => { resume = resolve; fail = reject; });
  return {promise, resume, fail};
}
function fixture() {
  const batch = createChatAttachmentBatch(), requests = [], chips = [], steps = [], errors = [];
  let active = true, endings = 0;
  const run = (...items) => batch.run(items, {
    eligible: () => active,
    progress: (i, total) => steps.push([i,total]),
    upload: (file, signal) => {
      const wait = deferred(); requests.push({file, signal, ...wait}); return wait.promise;
    },
    ready: (file, url) => chips.push([file, url]),
    failed: (file) => errors.push(file),
    finished: () => { endings++; },
  });
  return { batch, requests, chips, steps, errors, run, deactivate: () => {active=false;}, get endings(){return endings;} };
}

test("the send lock is synchronous, covers the full batch and posts no message", async () => {
  const f=fixture(), pending=f.run("a","b");
  assert.equal(f.batch.busy,true);
  await f.run("duplicate");
  assert.deepEqual(f.requests.map(r=>r.file), ["a"]);
  f.requests[0].resume("url-a"); await Promise.resolve();
  assert.deepEqual(f.chips,[["a","url-a"]]); assert.equal(f.batch.busy,true);
  f.requests[1].resume("url-b"); await pending;
  assert.deepEqual(f.steps,[[1,2],[2,2]]); assert.equal(f.batch.busy,false); assert.equal(f.endings,1);
});

test("an upload ignoring abort cannot append a stale item, run the old queue, or unlock a new batch", async () => {
  const f=fixture(), old=f.run("old","queued");
  assert.equal(f.batch.cancel(),true); assert.equal(f.requests[0].signal.aborted,true);
  const fresh=f.run("fresh");
  f.requests[0].resume("old-url"); await old;
  assert.equal(f.batch.busy,true); assert.equal(f.endings,0); assert.deepEqual(f.chips,[]);
  f.requests[1].resume("fresh-url"); await fresh;
  assert.deepEqual(f.requests.map(r=>r.file),["old","fresh"]); assert.deepEqual(f.chips,[["fresh","fresh-url"]]);
});

test("scope loss or a late failure cannot add a chip or start another request", async () => {
  for (const fail of [true,false]) {
    const f=fixture(), task=f.run("former","next"); f.deactivate();
    if (fail) f.requests[0].fail(new Error("stale")); else f.requests[0].resume("stale-url");
    await task; await f.run("forbidden");
    assert.deepEqual(f.chips,[]); assert.deepEqual(f.errors,[]); assert.equal(f.requests.length,1);
  }
});

test("a failure keeps completed chips, stops remaining files, and never retries on its own", async () => {
  const f=fixture(), task=f.run("ready","failed","still-queued");
  f.requests[0].resume("url"); await Promise.resolve();
  f.requests[1].fail(new Error("offline")); await task;
  assert.equal(f.batch.busy,false); assert.deepEqual(f.chips,[["ready","url"]]);
  assert.deepEqual(f.errors,["failed"]); assert.deepEqual(f.requests.map(r=>r.file),["ready","failed"]);
});
