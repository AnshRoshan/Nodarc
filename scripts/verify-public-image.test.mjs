import assert from "node:assert/strict";
import test from "node:test";
import { verifyPublicImage } from "./verify-public-image.mjs";

const digest = "sha256:" + "b".repeat(64);
const token = () => Response.json({ token: "anonymous-pull-only" });
const manifest = () => new Response(null, { headers: { "Docker-Content-Digest": digest } });

test("only an anonymous, scoped, same-registry read yields a copyable digest", async () => {
  const calls = [];
  const ref = await verifyPublicImage("Example/Cortex", digest, (url, opts) => {
    calls.push({ url: new URL(url), opts });
    return calls.length === 1 ? token() : manifest();
  });
  assert.equal(ref, "ghcr.io/example/cortex@" + digest);
  assert.equal(calls.length, 2);
  const [auth, read] = calls;
  assert.equal(auth.url.origin, "https://ghcr.io");
  assert.equal(auth.url.pathname, "/token");
  assert.equal(auth.url.searchParams.get("scope"), "repository:example/cortex:pull");
  assert.equal(auth.opts.headers, undefined);
  assert.equal(read.opts.method, "HEAD");
  assert.equal(read.url.href, "https://ghcr.io/v2/example/cortex/manifests/" + digest);
  assert.equal(read.opts.headers.Authorization, "Bearer anonymous-pull-only");
  assert.match(read.opts.headers.Accept, /vnd.oci.image.index.v1/);
  for (const { opts } of calls) {
    assert.equal(opts.redirect, "error");
    assert.ok(opts.signal instanceof AbortSignal);
  }
});

test("a denied or malformed anonymous token never makes a manifest request", async () => {
  for (const response of [new Response(null, { status: 403 }), Response.json({})]) {
    let count = 0;
    await assert.rejects(verifyPublicImage("example/cortex", digest, () => {
      count++;
      return response;
    }));
    assert.equal(count, 1);
  }
});

test("a private, missing, or wrong-digest manifest never gets reported as public", async () => {
  for (const response of [
    new Response(null, { status: 401 }), new Response(null, { status: 404 }),
    new Response(null), new Response(null, { headers: { "Docker-Content-Digest": digest.replaceAll("b", "a") } }),
  ]) {
    let count = 0;
    await assert.rejects(verifyPublicImage("example/cortex", digest, () => ++count === 1 ? token() : response),
      /manifest verification failed/);
    assert.equal(count, 2);
  }
});

test("tags, untrusted repository paths and URLs do not reach the network", async () => {
  for (const [name, ref] of [
    ["example/cortex", "latest"], ["example/cortex", null],
    ["https://other.invalid/x", digest], ["x/y?scope=*", digest],
    ["..", digest], ["example/..", digest], ["example/cortex", "sha256:short"],
  ]) {
    let called = false;
    await assert.rejects(verifyPublicImage(name, ref, () => { called = true; }), /Invalid/);
    assert.equal(called, false);
  }
});
