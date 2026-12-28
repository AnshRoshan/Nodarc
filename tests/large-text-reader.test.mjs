import assert from "node:assert/strict";
import test from "node:test";
import { PREVIEW_BYTES, readTextPrefix } from "../src/largeTextReader.ts";

const encode = (s) => new TextEncoder().encode(s);
function streamResponse(chunks, headers = { "content-type": "text/plain; charset=utf-8" }) {
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      if (chunks.length) controller.enqueue(chunks.shift());
      else controller.close();
    },
    cancel() { cancelled = true; },
  });
  return { response: new Response(body, { headers }), cancelled: () => cancelled };
}

test("empty, complete and exact-limit text are not labeled truncated", async () => {
  for (const text of ["", "a𐍈b", "x".repeat(PREVIEW_BYTES)]) {
    const bytes = encode(text);
    const { response } = streamResponse([bytes.slice(0, 3), bytes.slice(3)]);
    assert.deepEqual(await readTextPrefix(response), { text, truncated: false });
  }
});
test("truncates at a byte boundary, omits a partial character and cancels remaining bytes", async () => {
  const text = "x".repeat(PREVIEW_BYTES - 2);
  const { response, cancelled } = streamResponse([encode(text), encode("𐍈more"), encode("tail"), encode("tail")]);
  assert.deepEqual(await readTextPrefix(response), { text, truncated: true });
  assert.equal(cancelled(), true);
});
test("never displays denial, error, HTML or missing body as file text", async () => {
  for (const status of [401, 403, 404, 503]) {
    await assert.rejects(readTextPrefix(new Response("body", { status })));
  }
  await assert.rejects(readTextPrefix(new Response("body", { headers: { "content-type": "text/html" } })));
  await assert.rejects(readTextPrefix(new Response(null)));
});
