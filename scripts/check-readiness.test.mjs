import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("check-readiness.sh", import.meta.url));
const posixOnly = { skip: process.platform === "win32" && "Image probe runs in a POSIX shell." };
const request = "GET /api/ready HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
const response = (status, body, extra = "") =>
  "HTTP/1.1 " + status + "\r\nContent-Length: " + Buffer.byteLength(body) +
  "\r\nConnection: close\r\n" + extra + "\r\n" + body;

function probe(env) {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", [script], {
      env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", data => { stdout += data; });
    child.stderr.on("data", data => { stderr += data; });
    // Tests enforce a deadline independently of the Docker HEALTHCHECK limit.
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("probe timed out")); }, 6_000);
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

test("image ships the loopback probe with a bounded, conservative health policy", async () => {
  const dockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
  const runtime = dockerfile.split("FROM alpine AS runtime")[1];
  assert.match(runtime, /^COPY scripts\/check-readiness\.sh \/usr\/local\/share\/nodarc\/check-readiness\.sh$/m);
  assert.match(runtime, /^HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD \[ "sh", "\/usr\/local\/share\/nodarc\/check-readiness\.sh" \]$/m);
});

test("operator probe validates the port, uses a fixed no-DNS loopback endpoint, and redacts arbitrary responses", posixOnly, async t => {
  const dir = await mkdtemp(join(tmpdir(), "nodarc-readiness-shell-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fakeNc = join(dir, "nc"), log = join(dir, "log");
  await writeFile(fakeNc, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(process.argv.slice(2))+"\\n");
let input="";
process.stdin.on("data",data=>{ input+=data; });
process.stdin.on("end",()=>{
  if(input!==${JSON.stringify(request)}) process.exit(9);
  process.stdout.write(process.env.FIXTURE_RESPONSE);
});
`);
  await chmod(fakeNc, 0o700);
  // Make the synthetic netcat test independent of a real socket and sleep.
  await writeFile(join(dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const base = { PATH: dir + delimiter + process.env.PATH, FIXTURE_LOG: log, FIXTURE_RESPONSE: response("200 OK", "ready\n"),
    http_proxy: "http://never-used.invalid", DOMAIN: "not-used.invalid" };
  for (const [port, target] of [[undefined, "3030"], ["+4107", "4107"], ["65535", "65535"]]) {
    const run = await probe({ ...base, ...(port === undefined ? {} : { PORT: port }) });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout, "");
    const calls = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(calls.at(-1), ["-n", "-w", "2", "127.0.0.1", target]);
  }
  for (const port of ["", "0", "65536", "-1", "fixture.invalid", "9\nother", "99999999999999999999999999"]) {
    const run = await probe({ ...base, PORT: port });
    assert.equal(run.code, 1);
    assert.match(run.stderr, /fixed decimal PORT/);
    assert.doesNotMatch(run.stderr, /fixture\.invalid|999999999/);
  }
  assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 3);
  for (const invalid of [
    "", response("503 Service Unavailable", "ready\n"), response("200 OK", "synthetic secret"),
    response("302 Found", "ready\n", "Location: https://never-used.invalid/\r\n"),
    response("200 OK", "ready\nextra\n"), "HTTP/1.1 200 OK\r\nready\n",
  ]) {
    const run = await probe({ ...base, PORT: "4107", FIXTURE_RESPONSE: invalid });
    assert.equal(run.code, 1, JSON.stringify(invalid));
    assert.equal(run.stdout, "");
    assert.equal(run.stderr, "Nodarc control database is not read-ready.\n");
  }
});

async function server(t, reply) {
  const sockets = new Set();
  const requests = [];
  const listener = net.createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let received = "", replied = false;
    socket.on("data", data => {
      received += data;
      if (!replied && received.includes("\r\n\r\n")) {
        replied = true;
        requests.push(received);
        // A premature client half-close before the delayed response is not a
        // valid request/response exchange with Hyper's default connection mode.
        setTimeout(() => { if (reply && !socket.destroyed && !socket.readableEnded) socket.end(reply); }, 100);
      }
    });
  });
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => listener.close(resolve));
  });
  return { port: String(listener.address().port), requests };
}

test("actual local nc exchanges succeed, reject 503 and redirects, and fail a stalled peer within the Docker budget", posixOnly, async t => {
  if (spawnSync("nc", ["-h"], { timeout: 2_000 }).error?.code === "ENOENT") {
    t.skip("nc not installed on this non-image test host"); return;
  }
  const trap = await server(t, response("200 OK", "ready\n"));
  const cases = await Promise.all([
    server(t, response("200 OK", "ready\n")),
    server(t, response("503 Service Unavailable", "not ready\n")),
    server(t, response("302 Found", "ready\n", "Location: http://127.0.0.1:" + trap.port + "/api/ready\r\n")),
    server(t, null),
  ]);
  const started = performance.now();
  const results = await Promise.all(cases.map(({ port }) => probe({
    PORT: port, DOMAIN: "fixture.invalid", http_proxy: "http://127.0.0.1:" + trap.port,
  })));
  assert.ok(performance.now() - started < 5_000, "actual probes must finish within the Docker timeout");
  assert.deepEqual(results.map(x => x.code), [0, 1, 1, 1]);
  assert.ok(results.every(x => x.stdout === ""));
  for (const fixture of cases) assert.deepEqual(fixture.requests, [request]);
  assert.deepEqual(trap.requests, []);
});
