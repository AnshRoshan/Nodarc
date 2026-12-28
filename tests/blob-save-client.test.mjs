import assert from "node:assert/strict";
import test from "node:test";
import { BlobSaveConflictError, saveFileBlob } from "../src/blobSaveClient.ts";

function fixture(t, response) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (...params) => {
    calls.push(params);
    return response;
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

test("binary writes use the exact loaded revision and return the acknowledged revision", async (t) => {
  const calls = fixture(t, Response.json({ ok: true, revision: 8 }));
  const bytes = new Uint8Array([4, 5, 6]);
  assert.equal(await saveFileBlob(42, bytes, 7), 8);
  assert.equal(calls.length, 1);
  const [url, init] = calls[0];
  assert.equal(url, "/api/files/42/blob");
  assert.equal(init.method, "PUT");
  assert.equal(init.credentials, "include");
  assert.equal(init.headers["Content-Type"], "application/octet-stream");
  assert.equal(init.headers["X-Cortex-Revision"], "7");
  assert.deepEqual(init.body, bytes);
});

test("HTTP 409 is a typed conflict, even with an unrelated error body; no retry or reload", async (t) => {
  const calls = fixture(t, new Response("stale", { status: 409 }));
  const bytes = new Uint8Array([7, 8, 9]);
  await assert.rejects(saveFileBlob(42, bytes, 7), BlobSaveConflictError);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].headers["X-Cortex-Revision"], "7");
});

for (const status of [401, 403, 503]) {
  test(`HTTP ${status} saying "changed" is not a revision conflict`, async (t) => {
    const calls = fixture(t, Response.json({ error: "File changed" }, { status }));
    await assert.rejects(
      saveFileBlob(42, new Uint8Array([0]), 7),
      error => !(error instanceof BlobSaveConflictError) && error.message === "File changed",
    );
    assert.equal(calls.length, 1);
  });
}
