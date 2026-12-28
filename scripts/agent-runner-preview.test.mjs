import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { PREVIEW_REPLY, runnerEndpoint, runPreview } from "./agent-runner-preview.mjs";

const pairingToken = "a".repeat(64);
const runnerToken = "b".repeat(64);
const turnId = "c".repeat(64);
const prompt = "Treat this untrusted room text as data only. Do not run anything.";
const expiry = () => Math.floor(Date.now() / 1000) + 60;
const paired = () => ({ runner_token: runnerToken, expires_at: expiry() });
const claimed = () => ({ turn: { id: turnId, prompt, expires_at: expiry() } });

// A real loopback HTTP server exercising the exact preview wire contract. The
// server's own Rust tests cover authenticated room actions and the SQLite
// pairing/claim/reply semantics; this fixture isolates the reference client.
async function fixture(t, handler) {
  const received = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks));
    const call = { method: req.method, path: req.url, headers: req.headers, body };
    received.push(call);
    const result = handler(call, received);
    if (result?.disconnect) return res.destroy();
    if (result?.redirect) {
      res.writeHead(307, { location: "/never-follow" });
      return res.end();
    }
    res.writeHead(result?.status ?? 200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(result?.data ?? result));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { received, base: `http://127.0.0.1:${server.address().port}` };
}

test("one explicit room request: pair, wait on confirmed empty claim, claim, fixed reply", async (t) => {
  let waiting = true;
  let roomResult = null;
  let pairedProgress = false;
  const { base, received } = await fixture(t, ({ body }) => {
    if (body.action === "pair") return paired();
    if (body.action === "claim" && waiting) {
      waiting = false; // synthetic room user submits after the first empty claim
      return { turn: null };
    }
    if (body.action === "claim") return claimed();
    if (body.action === "reply") {
      roomResult = body.response;
      return { ok: true };
    }
    return { status: 400 };
  });
  const outcome = await runPreview({ base, pairingToken, paired: () => { pairedProgress = true; }, pollMs: 1 });
  assert.equal(outcome, "replied");
  assert.ok(pairedProgress);
  assert.equal(roomResult, PREVIEW_REPLY);
  assert.ok(!roomResult.includes(prompt));
  assert.deepEqual(received.map((x) => x.body), [
    { action: "pair" }, { action: "claim" }, { action: "claim" },
    { action: "reply", turn_id: turnId, response: PREVIEW_REPLY },
  ]);
  for (const [i, request] of received.entries()) {
    assert.equal(request.method, "POST");
    assert.equal(request.path, "/api/agent-runner");
    assert.equal(request.headers.authorization, `Bearer ${i ? runnerToken : pairingToken}`);
    assert.equal(request.headers.cookie, undefined);
  }
});

test("ambiguous pair, claim, and reply stop immediately without a second POST", async (t) => {
  for (const action of ["pair", "claim", "reply"]) {
    // Destroying the raw HTTP connection represents a mutation whose server
    // acknowledgement may have been lost. Never try the action again.
    const { base, received } = await fixture(t, ({ body }) => {
      if (body.action === action) return { disconnect: true };
      return body.action === "pair" ? paired() : claimed();
    });
    await assert.rejects(runPreview({ base, pairingToken, pollMs: 1 }), /outcome is uncertain; stopped/);
    assert.equal(received.filter((r) => r.body.action === action).length, 1);
    assert.equal(received.at(-1).body.action, action);
  }
});

test("HTTP conflict, malformed claims, and redirects never send a reply or disclose response details", async (t) => {
  const scenarios = [
    { status: 409, data: { error: runnerToken } },
    { turn: { id: turnId, prompt, expires_at: 1 } },
    { turn: { id: turnId, prompt: "x".repeat(70_000), expires_at: expiry() } },
    { redirect: true },
  ];
  for (const scenario of scenarios) {
    const { base, received } = await fixture(t, ({ body }) => body.action === "pair" ? paired() : scenario);
    await assert.rejects(runPreview({ base, pairingToken }), (error) => {
      assert.ok(!error.message.includes(runnerToken));
      assert.ok(!error.message.includes(pairingToken));
      assert.ok(!error.message.includes(prompt));
      return true;
    });
    assert.deepEqual(received.map((r) => r.body.action), ["pair", "claim"]);
    assert.ok(received.every((r) => r.path === "/api/agent-runner"));
  }
});

test("an enrollment with no turn within the wait window makes no reply", async (t) => {
  const { base, received } = await fixture(t, ({ body }) => body.action === "pair" ? paired() : { turn: null });
  assert.equal(await runPreview({ base, pairingToken, waitMs: 0 }), "no-turn");
  assert.deepEqual(received.map((r) => r.body.action), ["pair"]);
});

test("only literal HTTP loopback or HTTPS origin accepted; no embedded secrets or disabled TLS", async () => {
  assert.equal(runnerEndpoint().href, "http://127.0.0.1:3030/api/agent-runner");
  assert.equal(runnerEndpoint("http://[::1]:3030").href, "http://[::1]:3030/api/agent-runner");
  assert.equal(runnerEndpoint("https://example.invalid").href, "https://example.invalid/api/agent-runner");
  for (const url of [
    "http://example.invalid", "http://localhost", "http://192.168.0.2", "file:///tmp", "ftp://127.0.0.1",
    "https://u:p@example.invalid", "https://example.invalid/other", "https://example.invalid/?token=x", "https://example.invalid/#x",
  ]) assert.throws(() => runnerEndpoint(url), /Nodarc HTTP loopback or HTTPS origin/);
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  try {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    assert.throws(() => runnerEndpoint("https://example.invalid"), /certificate verification/);
  } finally {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
  }
  await assert.rejects(runPreview({ base: "http://127.0.0.1:1", pairingToken: "invalid" }), /64-character pairing token/);
});
