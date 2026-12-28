import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("smoke-local-image.sh", import.meta.url));
const posix = { skip: process.platform === "win32" && "POSIX self-host helper" };
const id = "1".repeat(64), directId = "2".repeat(64), image = "sha256:" + "a".repeat(64), socket = "unix:///fake.sock";

// Exercise the actual sh entry point via a recording Docker CLI. These tests
// verify orchestration only, never claim to have booted a real container.
async function fixture(t, mode = "ok", overrides = {}, args = []) {
  const dir = await mkdtemp(join(tmpdir(), "cortex-image-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "log");
  await writeFile(log, "");
  const docker = join(dir, "docker");
  await writeFile(docker, String.raw`#!/bin/sh
set -eu
# NUL-delimit arguments and terminate each call with an empty argument.
printf '%s\0' "$@" '' >> "$LOG"
case "$1:$2" in
  context:show) echo fake; exit 0;;
  context:inspect)
    if [ "$CASE" = remote ]; then echo ssh://example.invalid; else echo "$EXPECTED_SOCKET"; fi
    exit 0;;
esac
# Imagine the ambient context switched as soon as the inspection returned.
# Every actual operation must supply the exact endpoint and clear the ambient
# environment, otherwise this fake daemon rejects it before touching anything.
[ "$1" = --host ] && [ "$2" = "$EXPECTED_SOCKET" ] || exit 6
[ -z "$(env | grep "^DOCKER_CONTEXT=" || :)" ] && [ -z "$(env | grep "^DOCKER_HOST=" || :)" ] || exit 7
shift 2
if [ "$1" != create ]; then [ -z "$(env | grep '^ADMIN_PASSWORD=' || :)" ] || exit 8; fi
case "$1" in
  image) [ "$CASE" != missing ] || exit 1; echo "$IMAGE_ID"; exit 0;;
esac
case "$1" in
  create)
    [ "$(printf %s "$ADMIN_PASSWORD" | wc -c)" -eq 48 ] || exit 2
    case "$ADMIN_PASSWORD" in *[!0123456789abcdef]*) exit 2;; esac
    for arg do case "$arg" in *"$ADMIN_PASSWORD"*) exit 2;; esac; done
    case " $* " in
      *" --volume /data "*) current="$DIRECT_ID";;
      *) current="$CONTAINER_ID";;
    esac
    if [ "$CASE" = invalid-id ] || { [ "$current" = "$DIRECT_ID" ] && [ "$CASE" = invalid-direct-id ]; }; then
      echo "existing-production-name"
    else echo "$current"; fi;;
  start) [ "$CASE" != start-failure ];;
  inspect)
    case "$3" in
      '{{.State.Running}}') if [ "$CASE" = exited ]; then echo false; else echo true; fi;;
      '{{.State.ExitCode}}')
        if [ "$CASE" = forced ] || { [ "$4" = "$DIRECT_ID" ] && [ "$CASE" = direct-forced ]; }; then echo 137; else echo 143; fi;;
      *) exit 5;;
    esac;;
  exec)
    case "$5" in *"sh /usr/local/share/nodarc/check-readiness.sh"*) :;; *) exit 11;; esac
    if [ "$2" = "$DIRECT_ID" ] && [ "$CASE" = direct-probe-failure ]; then exit 1; fi
    if [ "$CASE" = probe-retry ] && [ ! -e "$LOG.first" ]; then : > "$LOG.first"; exit 1; fi;;
  stop) :;;
  rm) [ "$CASE" != cleanup-failure ];;
  *) exit 5;;
esac
`);
  await chmod(docker, 0o700);
  // Keep exhausted retry cases fast without changing the production retry budget.
  await writeFile(join(dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const result = spawnSync("sh", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, DOCKER_HOST: "", DOCKER_CONTEXT: "", PATH: dir + ":" + process.env.PATH,
      CASE: mode, LOG: log, IMAGE_ID: image, CONTAINER_ID: id, DIRECT_ID: directId, EXPECTED_SOCKET: socket, ADMIN_PASSWORD: "operator-sentinel-do-not-use", ...overrides },
  });
  const calls = (await readFile(log, "utf8")).split("\0\0").filter(Boolean).map(call => call.split("\0"));
  assert.ok(!JSON.stringify([calls, result.stdout, result.stderr]).includes("operator-sentinel-do-not-use"));
  const operations = calls.filter(call => call[0] !== "context");
  for (const call of operations) assert.deepEqual(call.slice(0, 2), ["--host", overrides.EXPECTED_SOCKET ?? socket]);
  return { ...result, calls: operations.map(call => call.slice(2)), discovery: calls.filter(call => call[0] === "context") };
}

test("preflight covers Caddy and Tini/direct startup on the same exact local image", posix, async t => {
  const { status, stdout, calls } = await fixture(t, "probe-retry");
  assert.equal(status, 0);
  assert.match(stdout, /Both modes passed the image read-readiness probe/);
  assert.match(stdout, /No graceful child shutdown, TLS/);
  const args = ["create", "--pull=never", "--network", "none",
    "-e", "ADMIN_PASSWORD", "-e", "ADMIN_USERNAME=nodarc-smoke"];
  assert.deepEqual(calls.filter(x => x[0] === "create"), [
    [...args, "-e", "DOMAIN=http://127.0.0.1:8080", image],
    [...args, "--volume", "/data", image],
  ]);
  const probes = calls.filter(x => x[0] === "exec");
  assert.deepEqual(probes.map(x => x[1]), [id, id, directId]);
  assert.match(probes[0].at(-1), /test -s \/data\/authpad.db; sh \/usr\/local\/share\/nodarc\/check-readiness\.sh; wget .*http:\/\/127.0.0.1:8080\//u);
  assert.deepEqual(probes[2].slice(0, -1), ["exec", directId, "/bin/sh", "-ec"]);
  assert.match(probes[2].at(-1), /cat \/proc\/1\/comm.*= tini/u);
  assert.match(probes[2].at(-1), /test -s \/usr\/local\/share\/licenses\/nodarc\/LICENSE/u);
  assert.match(probes[2].at(-1), /test -s \/app\/dist\/licenses\/sheetjs-0\.20\.3-LICENSE\.txt/u);
  assert.match(probes[2].at(-1), /test -s \/app\/dist\/licenses\/sheetjs-0\.20\.3-attribution\.txt/u);
  assert.match(probes[2].at(-1), /http:\/\/127.0.0.1:3030\/api\/ready.*= ready/u);
  assert.match(probes[2].at(-1), /^\s*sh \/usr\/local\/share\/nodarc\/check-readiness\.sh$/m);
  assert.match(probes[2].at(-1), /http:\/\/127.0.0.1:3030\/ .*grep/u);
  assert.deepEqual(calls.filter(x => x[0] === "stop" || x[0] === "rm"), [
    ["stop", "-t", "12", id], ["rm", "-v", id],
    ["stop", "-t", "12", directId], ["rm", "-v", directId],
  ]);
  assert.deepEqual(calls.at(-1), ["rm", "-v", directId]);
});

test("a direct-mode failure cannot pass because Caddy succeeded or clean up a guessed ID", posix, async t => {
  for (const mode of ["invalid-direct-id", "direct-probe-failure", "direct-forced"]) {
    const { status, stdout, calls } = await fixture(t, mode);
    assert.notEqual(status, 0);
    assert.doesNotMatch(stdout, /Passed:/u);
    const cleanup = calls.filter(x => x[0] === "rm");
    assert.deepEqual(cleanup, mode === "invalid-direct-id" ? [["rm", "-v", id]] :
      [["rm", "-v", id], ["rm", "-f", "-v", directId]]);
    if (mode === "direct-probe-failure") {
      assert.equal(calls.filter(x => x[0] === "exec" && x[1] === directId).length, 30);
      assert.ok(!calls.some(x => x[0] === "stop" && x.at(-1) === directId));
    }
  }
});

test("missing image and remote Docker contexts/hosts never create a container", posix, async t => {
  for (const [mode, env] of [["missing", {}], ["remote", {}], ["ok", { DOCKER_HOST: "tcp://example.invalid:2375" }]]) {
    const { status, calls } = await fixture(t, mode, env);
    assert.notEqual(status, 0);
    assert.ok(!calls.some(x => x[0] === "create" || x[0] === "rm"));
  }
});

test("a direct local host is pinned, while explicit context takes precedence", posix, async t => {
  const direct = await fixture(t, "ok", { DOCKER_HOST: "unix:///other.sock", EXPECTED_SOCKET: "unix:///other.sock" });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.discovery.length, 0);
  const context = await fixture(t, "ok", { DOCKER_CONTEXT: "chosen", DOCKER_HOST: "tcp://example.invalid:2375" });
  assert.equal(context.status, 0, context.stderr);
  assert.deepEqual(context.discovery.map(call => call.slice(0, 2)), [["context", "show"], ["context", "inspect"]]);
});

test("invalid create output is not used as a container ID", posix, async t => {
  const { status, calls } = await fixture(t, "invalid-id");
  assert.notEqual(status, 0);
  assert.deepEqual(calls.map(call => call[0]), ["image", "create"]);
});

test("startup, shutdown or cleanup errors cannot report success or target any other container", posix, async t => {
  for (const mode of ["start-failure", "exited", "forced", "cleanup-failure"]) {
    const { status, stdout, calls } = await fixture(t, mode);
    assert.notEqual(status, 0);
    assert.doesNotMatch(stdout, /Passed:/u);
    const cleanup = calls.filter(x => x[0] === "rm");
    assert.ok(cleanup.length);
    for (const call of cleanup) assert.equal(call.at(-1), id);
  }
});

test("an explicit reviewed image ID must match before starting anything", posix, async t => {
  const matching = await fixture(t, "ok", {}, [image]);
  assert.equal(matching.status, 0, matching.stderr);
  assert.equal(matching.calls.find(c => c[0] === "create").at(-1), image);
  const stale = await fixture(t, "ok", {}, ["sha256:" + "b".repeat(64)]);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /does not match the reviewed image ID/);
  assert.deepEqual(stale.calls.map(c => c[0]), ["image"]);
  for (const bad of ["", "nodarc:local", "sha256:" + "A".repeat(64), "sha256:" + "a".repeat(63)]) {
    const denied = await fixture(t, "ok", {}, [bad]);
    assert.notEqual(denied.status, 0);
    assert.deepEqual(denied.calls, []);
    assert.deepEqual(denied.discovery, []);
  }
});
