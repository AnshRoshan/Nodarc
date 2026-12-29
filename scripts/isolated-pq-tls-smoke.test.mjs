import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("isolated-pq-tls-smoke.sh", import.meta.url));
const image = "sha256:" + "a".repeat(64), id = "b".repeat(64);
const linux = { skip: process.platform !== "linux" && "Linux isolated Docker fixture" };

async function fixture(t, mode, backendReady = true) {
  const dir = await mkdtemp(join(tmpdir(), "nodarc-pq-readiness-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  await writeFile(log, "");
  // These stand-ins execute no Docker, Go compiler or OpenSSL. Exercise only
  // the real shell orchestration, private output classification and cleanup.
  await writeFile(join(dir, "docker"), String.raw`#!/bin/sh
set -eu
printf '%s\0' "$@" '' >> "$LOG"
[ "$1" = --host ] && [ "$2" = unix:///fake.sock ] || exit 9
[ -z "\${DOCKER_HOST:-}" ] && [ -z "\${DOCKER_CONTEXT:-}" ] || exit 9
shift 2
case "$1" in
  image) printf '%s linux/amd64\n' "$IMAGE";;
  create)
    [ "\${#ADMIN_PASSWORD}" = 48 ] || exit 9
    case " $* " in *' --pull=never --platform linux/amd64 --network none '*) :;; *) exit 9;; esac
    printf '%s\n' "$ID";;
  start|stop|rm) [ "$ID" = "$(printf '%s\n' "$@" | tail -n 1)" ] || exit 9;;
  inspect)
    [ "$4" = "$ID" ] || exit 9
    case "$3" in
      '{{.State.Running}}') if [ "$MODE" = stopped ]; then echo false; else echo true; fi;;
      '{{.State.ExitCode}}') echo 143;;
      *) exit 9;;
    esac;;
  exec)
    case "$*" in
      "exec -e GODEBUG=tlsmlkem=1 $ID /fixture/probe ready")
        case "$MODE" in
          success)
            [ -e "$LOG.ready" ] && exit 0
            : > "$LOG.ready"; echo 'verified TLS handshake failed: dial tcp synthetic-secret: connect' >&2;;
          tcp) echo 'verified TLS handshake failed: dial tcp synthetic-secret: connect' >&2;;
          cert) echo 'verified TLS handshake failed: tls: failed to verify certificate: synthetic-secret' >&2;;
          handshake) echo 'verified TLS handshake failed: remote error: tls: synthetic-secret' >&2;;
          trust) echo 'Missing synthetic fixture trust anchor.' >&2;;
          state) echo 'unexpected TLS version, resumption or verification state' >&2;;
          http) echo 'HTTPS app readiness did not return HTTP 200 ready' >&2;;
          *) echo '::warning::synthetic-secret' >&2;;
        esac
        exit 1;;
      "exec -e GODEBUG=tlsmlkem=1 $ID /fixture/probe check") [ "$MODE" = success ] || exit 9; echo 'synthetic full check';;
      "exec $ID caddy version")
        if [ "$MODE" = unknown ]; then echo 'synthetic-secret'; else echo 'v2.10.2 synthetic-secret'; fi;;
      "exec $ID sh /usr/local/share/nodarc/check-readiness.sh")
        echo 'synthetic-secret' >&2; [ "$BACKEND_READY" = yes ];;
      *) exit 9;;
    esac;;
  *) exit 9;;
esac
`.replaceAll("\\\${", "\${"), { mode: 0o700 });
  await writeFile(join(dir, "go"), '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = -o ]; then shift; touch "$1"; fi; shift; done\n', { mode: 0o700 });
  await writeFile(join(dir, "openssl"), '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -out|-keyout) shift; touch "$1";; esac; shift; done\n', { mode: 0o700 });
  await writeFile(join(dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const result = spawnSync("sh", [script, image], {
    encoding: "utf8", timeout: 12000,
    env: { ...process.env, PATH: dir + ":" + process.env.PATH, GO: join(dir, "go"),
      DOCKER_HOST: "unix:///fake.sock", DOCKER_CONTEXT: "", ADMIN_PASSWORD: "operator-secret",
      MODE: mode, BACKEND_READY: backendReady ? "yes" : "no", LOG: log, IMAGE: image, ID: id },
  });
  const calls = (await readFile(log, "utf8")).split("\0\0").filter(Boolean).map(c => c.split("\0"));
  for (const c of calls) assert.deepEqual(c.slice(0, 2), ["--host", "unix:///fake.sock"]);
  assert.doesNotMatch(JSON.stringify({ calls, stdout: result.stdout, stderr: result.stderr }), /operator-secret/);
  return { ...result, calls: calls.map(c => c.slice(2)) };
}

test("all failed readiness stages remain failures, with bounded fixed diagnostics and unchanged exact cleanup", linux, async t => {
  for (const [mode, category] of [
    ["tcp", "TCP connection"], ["cert", "certificate verification"], ["handshake", "verified TLS handshake"],
    ["trust", "fixture trust anchor"], ["state", "TLS state verification"], ["http", "HTTPS readiness response"],
    ["unknown", "unclassified probe or transport failure"],
  ]) {
    const backendReady = mode !== "http";
    const r = await fixture(t, mode, backendReady);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /Verified TLS 1\.3 readiness was not observed/);
    assert.ok(r.stderr.includes("Last isolated readiness probe: " + category + " (exit 1)."));
    assert.match(r.stderr, backendReady ? /Direct backend read-readiness observed in the fixture; this is not TLS evidence/ :
      /Direct backend read-readiness not observed in the fixture/);
    assert.match(r.stderr, mode === "unknown" ? /Fixture Caddy version: unavailable/ : /Fixture Caddy version: v2\.10\.2/);
    assert.doesNotMatch(r.stdout + r.stderr, /synthetic-secret|::warning::|diagnostic passed/);
    assert.equal(r.calls.filter(c => c.at(-1) === "ready").length, 15);
    assert.equal(r.calls.filter(c => c.at(-1) === "/usr/local/share/nodarc/check-readiness.sh").length, 1);
    assert.equal(r.calls.filter(c => c.at(-1) === "version").length, 1);
    assert.ok(!r.calls.some(c => c.at(-1) === "check" || c[0] === "stop" || c[0] === "logs"));
    assert.deepEqual(r.calls.at(-1), ["rm", "-f", "-v", id]);
  }
});

test("eventual ready success still requires the identical checked probe and verified shutdown", linux, async t => {
  const r = await fixture(t, "success");
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /Last isolated readiness probe|synthetic-secret|read-readiness/);
  assert.match(r.stdout, /Isolated embedded TLS diagnostic passed/);
  assert.equal(r.calls.filter(c => c.at(-1) === "ready").length, 2);
  assert.equal(r.calls.filter(c => c.at(-1) === "check").length, 1);
  assert.ok(!r.calls.some(c => c.at(-1) === "/usr/local/share/nodarc/check-readiness.sh"));
  assert.deepEqual(r.calls.filter(c => c[0] === "stop" || c[0] === "rm"), [["stop", "-t", "12", id], ["rm", "-v", id]]);
});

test("an early container exit remains a distinct failure with exact-ID cleanup", linux, async t => {
  const r = await fixture(t, "stopped");
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /Isolated embedded HTTPS fixture stopped before readiness/);
  assert.ok(!r.calls.some(c => c[0] === "exec"));
  assert.deepEqual(r.calls.at(-1), ["rm", "-f", "-v", id]);
});
