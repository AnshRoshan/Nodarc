import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

const entrypoint = fileURLToPath(new URL("../docker-entrypoint.sh", import.meta.url));
// Both programs are disposable local processes, not the real app or Caddy.
// Install handlers explicitly so the tests also cover INT delivered to an
// asynchronously started POSIX shell child, which may inherit ignored INT.
const fakeChild = `#!${process.execPath}\n` + String.raw`
const fs = require("node:fs");
const path = require("node:path");
const role = path.basename(process.argv[1]) === "caddy" ? "proxy" : "backend";
const log = (event, extra = {}) => fs.appendFileSync(process.env.FIXTURE_LOG,
  JSON.stringify({ role, pid: process.pid, event, ...extra }) + "\n");
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    log("signal", { signal });
    if (process.env.FIXTURE_STUBBORN !== role) process.exit(0);
  });
}
log("start", { secure: process.env.COOKIE_SECURE ?? null, upstream: process.env.CORTEX_UPSTREAM ?? null,
  port: process.env.PORT ?? null, args: process.argv.slice(2) });
if (process.env.FIXTURE_DIRECT === "1") process.exit(19);
const exitCode = Number(process.env[role === "backend" ? "FIXTURE_BACKEND_EXIT" : "FIXTURE_PROXY_EXIT"]);
if (process.env.FIXTURE_EARLY_EXIT === role) process.exit(exitCode);
setInterval(() => {
  if (fs.existsSync(path.join(process.env.FIXTURE_DIR, role + ".exit"))) process.exit(exitCode);
}, 20);
`;

async function bounded(promise, milliseconds = 12_000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("fixture timed out")), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

async function fixture(t, { domain = true, backendExit = 23, proxyExit = 37, stubborn = "", earlyExit = "", port, upstream, ownerReset } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cortex-entrypoint-"));
  const logPath = join(dir, "children.jsonl");
  let child;
  let done;
  async function events() {
    const contents = await readFile(logPath, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    // A short append is atomic on the fixture's local filesystem. Ignore any
    // unfinished final line if reading while the other child is writing it.
    return contents.split("\n").slice(0, -1).filter(Boolean).map(JSON.parse);
  }
  t.after(async () => {
    if (child && (child.exitCode === null && child.signalCode === null ||
        (await events()).some((event) => event.event === "start" && alive(event.pid)))) {
      // This test's own newly created process group, not any outside process.
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    if (done) await bounded(done, 2_000).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  for (const name of ["rustpad-server", "caddy"]) {
    const path = join(dir, name);
    await writeFile(path, fakeChild);
    await chmod(path, 0o700);
  }
  // Do not inherit actual administrator credentials, provider keys, or DOMAIN.
  const env = {
    PATH: [dir, "/usr/bin", "/bin"].join(delimiter),
    HOME: dir,
    FIXTURE_LOG: logPath,
    FIXTURE_DIR: dir,
    ...(port !== undefined ? { PORT: port } : {}),
    ...(upstream !== undefined ? { CORTEX_UPSTREAM: upstream } : {}),
    ...(ownerReset !== undefined ? { OWNER_2FA_RESET: ownerReset } : {}),
    FIXTURE_BACKEND_EXIT: String(backendExit),
    FIXTURE_PROXY_EXIT: String(proxyExit),
    FIXTURE_STUBBORN: stubborn,
    FIXTURE_EARLY_EXIT: earlyExit,
    ...(domain ? { DOMAIN: "fixture.invalid" } : { FIXTURE_DIRECT: "1" }),
  };
  child = spawn("/bin/sh", [entrypoint], {
    cwd: dir, env, detached: true, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stderr }));
  });
  return {
    child,
    stop: (role) => writeFile(join(dir, role + ".exit"), "exit"),
    done: () => bounded(done),
    events,
    async ready() {
      const deadline = performance.now() + 5_000;
      while (performance.now() < deadline) {
        const started = (await events()).filter((event) => event.event === "start");
        if (started.length === 2) {
          assert.deepEqual(started.map((event) => event.role).sort(), ["backend", "proxy"]);
          assert.ok(started.every((event) => event.secure === "1"));
          assert.deepEqual(started.find((event) => event.role === "proxy").args,
            ["run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]);
          return started;
        }
        await delay(20);
      }
      assert.fail("both synthetic children did not start");
    },
    async assertStopped(started) {
      for (const event of started) assert.equal(alive(event.pid), false, `${event.role} must be reaped`);
    },
  };
}

test("no DOMAIN preserves direct exec, status and no implicit HTTPS cookie or proxy", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t, { domain: false });
  const result = await f.done();
  assert.equal(result.code, 19);
  assert.equal(result.signal, null);
  const started = (await f.events()).filter((event) => event.event === "start");
  assert.deepEqual(started.map(({ role }) => role), ["backend"]);
  assert.equal(started[0].pid, f.child.pid, "the shell must exec, not wrap, the backend");
  assert.equal(started[0].secure, null);
  await f.assertStopped(started);
});

test("explicit or malformed recovery flags never start Caddy, even with DOMAIN configured", { timeout: 15_000 }, async (t) => {
  for (const ownerReset of ["1", "invalid"]) {
    const f = await fixture(t, { ownerReset, earlyExit: "backend", backendExit: 19 });
    const result = await f.done();
    assert.equal(result.code, 19);
    const started = (await f.events()).filter(e => e.event === "start");
    assert.deepEqual(started.map(e => e.role), ["backend"]);
    assert.equal(started[0].pid, f.child.pid);
    assert.equal(started[0].secure, null);
    await f.assertStopped(started);
  }
});

test("empty and zero recovery flags preserve embedded HTTPS startup", { timeout: 15_000 }, async (t) => {
  for (const ownerReset of ["", "0"]) {
    const f = await fixture(t, { ownerReset });
    const started = await f.ready();
    f.child.kill("SIGTERM");
    assert.equal((await f.done()).code, 143);
    await f.assertStopped(started);
  }
});

test("embedded proxy follows the backend listener and preserves an explicit upstream", { timeout: 20_000 }, async (t) => {
  const caddy = await readFile(new URL("../Caddyfile", import.meta.url), "utf8");
  const fallback = caddy.match(/reverse_proxy \{\$CORTEX_UPSTREAM:([^}]+)\}/u)?.[1];
  for (const [port, upstream, expected] of [
    ["4107", undefined, "127.0.0.1:4107"],
    [undefined, undefined, "127.0.0.1:3030"],
    ["4108", "other-service:5000", "other-service:5000"],
  ]) {
    const f = await fixture(t, { port, upstream });
    const started = await f.ready();
    assert.equal(started.find(e => e.role === "backend").port, port ?? null);
    assert.equal(started.find(e => e.role === "proxy").upstream ?? fallback, expected);
    f.child.kill("SIGTERM");
    await f.done();
    await f.assertStopped(started);
  }
});

test("embedded default rejects an unusable port before starting either child", async (t) => {
  for (const port of ["", "0", "65536", "nonnumeric", "4107\nother"]) {
    const f = await fixture(t, { port, earlyExit: "backend" });
    assert.equal((await f.done()).code, 2, JSON.stringify(port));
    assert.deepEqual(await f.events(), []);
  }
});

// An ordinary subprocess never reproduces Linux's special PID-1 signal rules.
// Optional on hosts without Tini or usable unprivileged PID namespaces. The
// published-image restore smoke separately checks the real Docker stop status.
test("direct HTTP as Linux PID 1 forwards TERM to a child with the default signal action", async (t) => {
  if (process.platform !== "linux") return t.skip("Linux PID namespaces required");
  const ns = ["--user", "--map-root-user", "--pid", "--fork", "--kill-child=SIGKILL"];
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin:/sbin" };
  if (spawnSync("tini", ["--version"], { env }).status !== 0 ||
      spawnSync("unshare", [...ns, "/bin/sh", "-c", 'test "$$" -eq 1'], { env }).status !== 0) {
    return t.skip("Tini and an available unprivileged PID namespace are required");
  }
  const dir = await mkdtemp(join(tmpdir(), "cortex-pid1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // This child signals ONLY its own nested namespace's init. exec sleep has
  // the normal TERM disposition, like the server; no synthetic TERM handler.
  await writeFile(join(dir, "rustpad-server"),
    "#!/bin/sh\n(sleep 0.1; kill -TERM 1) &\nexec sleep 30\n", { mode: 0o700 });
  const run = spawnSync("unshare", [...ns, "/bin/sh", entrypoint], {
    cwd: dir, env, timeout: 10_000, killSignal: "SIGKILL", encoding: "utf8",
  });
  // --kill-child also kills the isolated namespace if the bounded test fails.
  assert.ifError(run.error);
  assert.equal(run.status, 143, run.stderr);
});

test("immediate backend startup failure cannot leave the proxy alive", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t, { earlyExit: "backend", backendExit: 29 });
  const result = await f.done();
  assert.equal(result.code, 29);
  assert.equal(result.signal, null);
  assert.match(result.stderr, /backend exited \(status 29\)/);
  const started = (await f.events()).filter((event) => event.event === "start");
  assert.ok(started.some((event) => event.role === "backend"));
  await f.assertStopped(started);
});

for (const { role, code, expected } of [
  { role: "backend", code: 23, expected: 23 },
  { role: "proxy", code: 37, expected: 37 },
  { role: "backend", code: 0, expected: 1 },
]) {
  test(`unexpected ${role} exit ${code} stops the peer and fails the container`, { timeout: 15_000 }, async (t) => {
    const f = await fixture(t, role === "backend" ? { backendExit: code } : { proxyExit: code });
    const started = await f.ready();
    await f.stop(role);
    const result = await f.done();
    assert.equal(result.code, expected);
    assert.equal(result.signal, null);
    assert.match(result.stderr, new RegExp(`${role} exited \\(status ${code}\\)`));
    const peer = role === "backend" ? "proxy" : "backend";
    assert.ok((await f.events()).some((event) => event.role === peer && event.signal === "SIGTERM"));
    await f.assertStopped(started);
  });
}

for (const { signal, status } of [
  { signal: "SIGTERM", status: 143 },
  { signal: "SIGINT", status: 130 },
]) {
  test(`${signal} sent only to the entrypoint forwards to both direct children`, { timeout: 15_000 }, async (t) => {
    const f = await fixture(t);
    const started = await f.ready();
    assert.equal(f.child.kill(signal), true);
    const result = await f.done();
    assert.equal(result.code, status);
    assert.equal(result.signal, null);
    const received = (await f.events()).filter((event) => event.signal === signal);
    assert.deepEqual(received.map((event) => event.role).sort(), ["backend", "proxy"]);
    await f.assertStopped(started);
  });
}

test("a child ignoring shutdown is forcibly reaped within the bounded grace period", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t, { stubborn: "proxy" });
  const started = await f.ready();
  const start = performance.now();
  await f.stop("backend");
  const result = await f.done();
  assert.equal(result.code, 23, "cleanup must not overwrite the original failure status");
  assert.match(result.stderr, /forcing termination/);
  assert.ok((await f.events()).some((event) => event.role === "proxy" && event.signal === "SIGTERM"));
  assert.ok(performance.now() - start >= 4_000, "give the peer a grace period before forcing termination");
  await f.assertStopped(started);
});
