import assert from "node:assert/strict";
import test from "node:test";
import { BoardUnavailableError, loadBoard, saveBoard } from "../src/boardAccess.ts";

function transport(t, handle) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url, init]);
    return handle();
  });
  return calls;
}

for (const status of [401, 403, 404]) {
  test(`a ${status} read or write ends the board visit without leaking its response body`, async t => {
    const calls = transport(t, () => new Response("private fixture detail", { status }));
    const denied = e => e instanceof BoardUnavailableError && !e.message.includes("private");
    await assert.rejects(loadBoard({ id: 7 }), denied);
    await assert.rejects(saveBoard(7, "{}", 3), denied);
    assert.equal(calls.length, 2);
  });
}
for (const status of [409, 429, 503]) {
  test(`a ${status} is not an access denial`, async t => {
    transport(t, () => new Response("", { status }));
    const temporary = e => e instanceof Error && !(e instanceof BoardUnavailableError);
    await assert.rejects(loadBoard({ id: 7 }), temporary);
    await assert.rejects(saveBoard(7, "{}", 3), temporary);
  });
}
test("a write finishing serialization after revocation cannot start a request", async t => {
  const calls = transport(t, () => Response.json({ ok: true, revision: 5 }));
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(loadBoard({ id: 7 }, ctrl.signal), BoardUnavailableError);
  await assert.rejects(saveBoard(7, "{}", 4, ctrl.signal), BoardUnavailableError);
  assert.equal(calls.length, 0);
});
test("preserves board read/write wire protocol and the visit cancellation signal", async t => {
  const responses = [
    new Response('{"elements":[]}', { headers: { "x-cortex-revision": "4" } }),
    Response.json({ ok: true, revision: 5 }),
  ];
  const calls = transport(t, () => responses.shift());
  const signal = new AbortController().signal;
  const result = await loadBoard({ id: 7 }, signal);
  assert.deepEqual(result, { text: '{"elements":[]}', revision: 4 });
  assert.equal(await saveBoard(7, result.text, result.revision, signal), 5);
  assert.equal(calls[0][0], "/api/files/7/raw");
  assert.equal(calls[0][1].cache, "no-store");
  assert.equal(calls[1][0], "/api/files/7/blob");
  assert.equal(calls[1][1].method, "PUT");
  assert.equal(calls[1][1].body, result.text);
  assert.equal(calls[1][1].headers["X-Cortex-Revision"], "4");
  assert.equal(calls[1][1].headers["Content-Type"], "application/octet-stream");
  for (const [, options] of calls) {
    assert.equal(options.signal, signal);
    assert.equal(options.credentials, "include");
  }
});
