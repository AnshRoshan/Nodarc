import assert from "node:assert/strict";
import test from "node:test";
import { saveBoard, BoardUnavailableError } from "../src/boardAccess.ts";
import { saveFileBlob, BlobSaveConflictError } from "../src/blobSaveClient.ts";

const writers = [
  ["board", (expected) => saveBoard(5, "{}", expected)],
  ["workbook", (expected) => saveFileBlob(5, new Uint8Array([1, 2]), expected)],
];
for (const [kind, write] of writers) {
  test(`${kind} accepts only the single committed revision returned by the save route`, async t => {
    let calls = 0, response;
    t.mock.method(globalThis, "fetch", async () => { calls++; return response; });
    const expected = 7;
    for (const invalid of [
      { ok: false, revision: 8 }, { revision: 8 }, { ok: true }, null, [],
      { ok: true, revision: "8" }, { ok: true, revision: 7 },
      { ok: true, revision: 9 }, { ok: true, revision: 7.5 },
    ]) {
      response = Response.json(invalid);
      await assert.rejects(write(expected), uncertain);
    }
    response = new Response("private fixture text");
    await assert.rejects(write(expected), uncertain);
    response = new Response(null, { status: 204 });
    await assert.rejects(write(expected), uncertain);
    response = Response.json({ ok: true, revision: Number.MAX_SAFE_INTEGER + 1 });
    await assert.rejects(write(Number.MAX_SAFE_INTEGER), uncertain);
    response = Response.json({ ok: true, revision: expected + 1 });
    assert.equal(await write(expected), 8);
    assert.equal(calls, 13, "the client never transparently repeats a write");
  });
}

function uncertain(err) {
  return err instanceof Error && !(err instanceof BoardUnavailableError) &&
    !(err instanceof BlobSaveConflictError) && err.message === "Could not confirm that the file was saved.";
}
