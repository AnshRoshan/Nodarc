import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const script = fileURLToPath(new URL("volume-snapshot.sh", import.meta.url));
const posixOnly = { skip: process.platform === "win32" && "Volume snapshot helper uses a POSIX shell and tar/gzip." };

// No Docker daemon or host volume is touched. The fixture records the exact
// CLI boundary and moves bytes using real tar inside synthetic directories.
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cortex-volume-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin"), source = join(root, "source"), destination = join(root, "backups"), target = join(root, "restored");
  for (const dir of [bin, source, destination, target, join(source, "blobs"), join(source, "orgs")]) await mkdir(dir);
  const files = {
    "authpad.db": "synthetic control bytes", "authpad.db-wal": "synthetic WAL bytes",
    "authpad.db-shm": "synthetic shared memory", "authpad.db.key": "A1".repeat(32),
    "blobs/object": "synthetic attachment bytes", "orgs/org-7.db": "synthetic tenant bytes",
    "orgs/org-7.db-wal": "synthetic tenant WAL",
  };
  for (const [path, content] of Object.entries(files)) await writeFile(join(source, path), content, { mode: 0o600 });
  const fakeDocker = join(bin, "docker");
  const log = join(root, "calls.jsonl");
  await writeFile(fakeDocker, `#!${process.execPath}\n` + String.raw`
const fs = require("node:fs");
const cp = require("node:child_process");
const raw = process.argv.slice(2);
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(raw) + "\n");
const mode = process.env.FIXTURE_MODE;
const pinned = "sha256:" + "a".repeat(64), socket = process.env.FIXTURE_SOCKET;
if (raw[0] === "context") {
  if (raw[1] === "show") { console.log(process.env.DOCKER_CONTEXT || "fixture-local"); process.exit(0); }
  if (raw[1] === "inspect" && raw[2] === "--format" && raw[3] === "{{.Endpoints.docker.Host}}") {
    console.log(mode === "remote-context" ? "ssh://fixture.invalid" : socket); process.exit(0);
  }
  process.exit(19);
}
// Treat the ambient active context as changed immediately after discovery.
// Any unpinned operation (including restore allocation) would hit the wrong
// daemon in this fixture. Explicit --host and unset ambient overrides are mandatory.
if (raw[0] !== "--host" || raw[1] !== socket ||
    Object.hasOwn(process.env, "DOCKER_CONTEXT") || Object.hasOwn(process.env, "DOCKER_HOST")) process.exit(18);
const args = raw.slice(2);
if (args[0] === "container" && args[1] === "inspect") {
  if (args.length !== 5 || args[2] !== "--format" || args[4] !== "cortex") process.exit(20);
  if (mode === "missing-container") process.exit(1);
  const status = mode === "live-container" ? "running" : "exited";
  const image = mode === "invalid-image" ? "cortex:moving" : pinned;
  const volume = mode === "custom-mounts" ? "" : "existing-volume";
  const layout = mode === "custom-layout" ? "custom" : "default";
  const configuredKeySource = mode === "external-config" ? "external" : "sidecar";
  // Match the old formatter too, so the regression test distinguishes a
  // successful but unsafe backup from a genuine CLI boundary failure.
  const keyVerdict = args[3].includes('{{$source}}') ? [configuredKeySource] : [];
  console.log([status, layout, ...keyVerdict, image, volume].join(" ")); process.exit(0);
}
if (args[0] === "volume" && args[1] === "inspect") process.exit(mode === "missing" ? 1 : 0);
if (args[0] === "image" && args[1] === "inspect") {
  if (mode === "missing-image") process.exit(1);
  if (args.length !== 5 || args[2] !== "--format" || args[3] !== "{{.Id}}" ||
      !["nodarc:local", pinned].includes(args[4])) process.exit(17);
  console.log(mode === "invalid-resolved-image" ? "moving:tag" :
    mode === "mismatched-resolved-image" ? "sha256:" + "b".repeat(64) : pinned);
  process.exit(0);
}
if (args[0] === "ps") {
  if (mode === "running" || (mode === "restarted" && fs.readFileSync(process.env.FIXTURE_LOG, "utf8")
      .trim().split("\n").map(JSON.parse).some(a => a[2] === "run"))) console.log("synthetic-writer");
  process.exit(0);
}
if (args[0] === "volume" && args[1] === "create" && args.length === 2) { console.log("generated-restore-volume"); process.exit(0); }
if (args[0] !== "run") process.exit(9);
if (!args.includes("--pull=never") || !args.includes("none") || !args.includes("--entrypoint") || args.includes("nodarc:local") || args[args.indexOf("--entrypoint") + 2] !== pinned) process.exit(10);
const mount = args[args.indexOf("--mount") + 1];
let result;
if (mount === "type=volume,src=existing-volume,dst=/data,readonly,volume-nocopy") {
  if (mode === "partial") { process.stdout.write("partial archive"); process.exit(7); }
  const inner = args.at(-3);
  if (!inner.startsWith("data=/data\n") || !inner.endsWith('check_layout "$1"\ntar -C "$data" -czf - .\n') ||
      args.at(-2) !== "cortex-snapshot") process.exit(11);
  // Execute the actual container shell program on the synthetic source.
  // Substitute only its literal root, never any arbitrary host path.
  result = cp.spawnSync("sh", ["-ec", inner.replace("data=/data\n", "data=$FIXTURE_SOURCE\n"), ...args.slice(-2)], {
    stdio: "inherit", env: { PATH: process.env.PATH, FIXTURE_SOURCE: process.env.FIXTURE_SOURCE },
  });
} else if (mount === "type=volume,src=generated-restore-volume,dst=/data,volume-nocopy") {
  const inner = args.at(-3);
  if (!inner.startsWith("data=/data\n") || !inner.endsWith('test -z "$(ls -A "$data")"\ntar -C "$data" -xzpf -\ncheck_layout "$1"\n') ||
      args.at(-2) !== "cortex-snapshot") process.exit(12);
  result = cp.spawnSync("sh", ["-ec", inner.replace("data=/data\n", "data=$FIXTURE_TARGET\n"), ...args.slice(-2)], {
    stdio: "inherit", env: { PATH: process.env.PATH, FIXTURE_TARGET: process.env.FIXTURE_TARGET },
  });
} else process.exit(14);
process.exit(result.status ?? 15);
`);
  await chmod(fakeDocker, 0o700);
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: root, FIXTURE_LOG: log, FIXTURE_SOURCE: source, FIXTURE_TARGET: target,
    FIXTURE_SOCKET: "unix:///fixture.sock" };
  const invoke = (keySource, mode, overrides, ...args) => spawnSync("sh", [script, ...args], {
    env: { ...env, FIXTURE_MODE: mode, CORTEX_SNAPSHOT_KEY_SOURCE: keySource, CORTEX_DATA_KEY: "synthetic-external-secret", ...overrides },
    encoding: "utf8",
  });
  const runWithKeySource = (keySource, mode, ...args) => invoke(keySource, mode, {}, ...args);
  const runWithDockerEnv = (overrides, mode, ...args) => invoke("sidecar", mode, overrides, ...args);
  const run = (...args) => runWithKeySource("sidecar", ...args);
  const rawCalls = async () => {
    const bytes = await readFile(log, "utf8").catch(error => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return bytes.trim().split("\n").filter(Boolean).map(JSON.parse);
  };
  const calls = async () => (await rawCalls()).filter(a => a[0] !== "context").map(a => {
    assert.equal(a[0], "--host");
    return a.slice(2);
  });
  return { source, destination, target, files, run, runWithKeySource, runWithDockerEnv, calls, rawCalls };
}

test("offline snapshot archives the full named volume and restores to a generated new target", posixOnly, async (t) => {
  const { source, destination, target, files, run, calls } = await fixture(t);
  const backup = run("normal", "backup", "existing-volume", destination);
  assert.equal(backup.status, 0, backup.stderr);
  const archive = backup.stdout.trim();
  assert.match(archive, /data\.tar\.gz$/u);
  assert.equal((await stat(archive)).mode & 0o777, 0o600);
  const pinned = "sha256:" + "a".repeat(64);
  assert.equal((await readFile(join(dirname(archive), "image-id"), "utf8")).trim(), pinned);
  assert.equal((await stat(join(dirname(archive), "image-id"))).mode & 0o777, 0o600);
  const restore = run("normal", "restore-new", archive);
  assert.equal(restore.status, 0, restore.stderr);
  assert.equal(restore.stdout.trim(), "generated-restore-volume");
  for (const [path, content] of Object.entries(files)) {
    assert.equal(await readFile(join(target, path), "utf8"), content);
    assert.equal(await readFile(join(source, path), "utf8"), content);
    assert.equal((await stat(join(target, path))).mode & 0o777, 0o600);
  }
  const log = await calls();
  assert.equal(log.filter((args) => args[0] === "run").length, 2);
  assert.deepEqual(log.filter(args => args[0] === "image"), [
    ["image", "inspect", "--format", "{{.Id}}", "nodarc:local"],
    ["image", "inspect", "--format", "{{.Id}}", "nodarc:local"],
  ]);
  assert.ok(log.filter(args => args[0] === "run").every(args =>
    args[args.indexOf("--entrypoint") + 2] === pinned && !args.includes("nodarc:local")));
  assert.deepEqual(log.find((args) => args[0] === "volume" && args[1] === "create"), ["volume", "create"]);
});

test("stopped synthetic SQLite control and tenant WAL records recover from the same full archive", posixOnly, async (t) => {
  const { source, destination, target, run } = await fixture(t);
  for (const name of ["authpad.db", "authpad.db-wal", "authpad.db-shm", "orgs/org-7.db", "orgs/org-7.db-wal"]) {
    await rm(join(source, name)); // fixture files only
  }
  // The synthetic writer intentionally exits without closing SQLite so WAL
  // pages remain. No application or process writes these databases during tar.
  const seed = `const {DatabaseSync}=require('node:sqlite');
    for(const path of process.argv.slice(1)) {
      const db=new DatabaseSync(path);
      db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE evidence(text TEXT); INSERT INTO evidence VALUES ('only in WAL');");
    }
    process.exit(0);`;
  const names = ["authpad.db", "orgs/org-7.db"];
  const writer = spawnSync(process.execPath, ["-e", seed, ...names.map((name) => join(source, name))]);
  assert.equal(writer.status, 0);
  for (const name of names) assert.ok((await stat(join(source, name + "-wal"))).size > 0);
  const backup = run("normal", "backup", "existing-volume", destination);
  assert.equal(backup.status, 0, backup.stderr);
  const restore = run("normal", "restore-new", backup.stdout.trim());
  assert.equal(restore.status, 0, restore.stderr);
  for (const name of names) {
    const database = new DatabaseSync(join(target, name));
    try {
      assert.equal(database.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.equal(database.prepare("SELECT text FROM evidence").get().text, "only in WAL");
    } finally { database.close(); }
  }
});

test("missing and running volumes or invalid mount names never initiate archive creation", posixOnly, async (t) => {
  const { destination, run, calls } = await fixture(t);
  assert.notEqual(run("missing", "backup", "existing-volume", destination).status, 0);
  const running = run("running", "backup", "existing-volume", destination);
  assert.notEqual(running.status, 0);
  assert.match(running.stderr, /Stop all containers/);
  assert.notEqual(run("normal", "backup", "existing-volume,dst=/other", destination).status, 0);
  assert.equal((await calls()).filter((args) => args[0] === "run" || args[1] === "create").length, 0);
  assert.deepEqual(await readdir(destination), []);
});

test("failed archive never receives final filename, corrupt archive never creates restore volume", posixOnly, async (t) => {
  const { destination, run, calls } = await fixture(t);
  const failed = run("partial", "backup", "existing-volume", destination);
  assert.notEqual(failed.status, 0);
  assert.equal(failed.stdout, "");
  const [subdir] = await readdir(destination);
  assert.deepEqual(await readdir(join(destination, subdir)), ["data.tar.gz.part"]);
  const partial = join(destination, subdir, "data.tar.gz.part");
  assert.notEqual(run("normal", "restore-new", partial).status, 0);
  assert.equal((await calls()).filter((args) => args[0] === "volume" && args[1] === "create").length, 0);
});


test("image-only backup discovers the stopped app and uses the exact local image for backup and restore", posixOnly, async (t) => {
  const { destination, files, target, run, calls } = await fixture(t);
  const backup = run("normal", "backup-container", "cortex", destination);
  assert.equal(backup.status, 0, backup.stderr);
  const archive = backup.stdout.trim();
  const sidecar = join(dirname(archive), "image-id");
  const pinned = (await readFile(sidecar, "utf8")).trim();
  assert.equal(pinned, "sha256:" + "a".repeat(64));
  assert.equal((await stat(sidecar)).mode & 0o777, 0o600);
  const restore = run("normal", "restore-new", archive, pinned);
  assert.equal(restore.status, 0, restore.stderr);
  for (const [path, content] of Object.entries(files)) assert.equal(await readFile(join(target, path), "utf8"), content);
  const invocations = await calls();
  assert.equal(invocations.filter(a => a[0] === "run").length, 2);
  for (const a of invocations.filter(a => a[0] === "run")) {
    assert.equal(a[a.indexOf("--entrypoint") + 2], pinned);
    assert.ok(a.includes("--pull=never"));
  }
  const template = invocations.find(a => a[0] === "container")[3];
  assert.ok(template.includes('.State.Status') && template.includes('eq (len .Mounts) 1') &&
    template.includes('eq .Type "volume"') && template.includes('eq .Destination "/data"'));
  assert.doesNotMatch(template, /json|Labels|\.Source/u);
  assert.ok(invocations.every(a => !a.includes("nodarc:local") && !["stop", "start", "pull", "tag"].includes(a[0])));
});

test("container backup rejects unsafe or unavailable sources without touching data", posixOnly, async (t) => {
  const { destination, run, calls } = await fixture(t);
  for (const mode of ["live-container", "custom-layout", "custom-mounts", "invalid-image", "missing-container", "missing-image", "invalid-resolved-image", "mismatched-resolved-image", "running"]) {
    const result = run(mode, "backup-container", "cortex", destination);
    assert.notEqual(result.status, 0, mode);
    assert.equal(result.stdout, "");
  }
  assert.notEqual(run("normal", "backup-container", "--help", destination).status, 0);
  assert.ok((await calls()).every(a => !["run", "start", "stop", "create", "pull", "tag"].includes(a[0])));
  assert.deepEqual(await readdir(destination), []);
});

test("container snapshot refuses a key-source mismatch before archiving or publishing", posixOnly, async t => {
  const { destination, files, source, run, runWithKeySource, calls } = await fixture(t);
  // A valid sidecar is not proof that this container uses it. The app
  // prioritizes CORTEX_DATA_KEY over the file, which can be left from an
  // older deployment even when the configured key is different.
  const sidecar = join(source, "authpad.db.key");
  assert.equal(await readFile(sidecar, "utf8"), files["authpad.db.key"]);
  const wrongDefault = run("external-config", "backup-container", "cortex", destination);
  const wrongExternal = runWithKeySource("external", "normal", "backup-container", "cortex", destination);
  for (const result of [wrongDefault, wrongExternal]) {
    assert.notEqual(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /synthetic-external-secret|A1A1A1A1/u);
  }
  assert.match(wrongDefault.stderr, /CORTEX_SNAPSHOT_KEY_SOURCE=external/);
  assert.match(wrongExternal.stderr, /no configured CORTEX_DATA_KEY/);
  assert.deepEqual(await readdir(destination), []);
  assert.ok((await calls()).every(a => !["volume", "image", "ps", "run"].includes(a[0])));
  // Explicitly acknowledging the external key remains supported. The
  // volume's current sidecar may be stale and is not the recovery key.
  const backup = runWithKeySource("external", "external-config", "backup-container", "cortex", destination);
  assert.equal(backup.status, 0, backup.stderr);
  assert.match(backup.stdout, /data\.tar\.gz\n$/u);
  assert.match(backup.stderr, /preserve and supply the same CORTEX_DATA_KEY/u);
  assert.equal((await calls()).find(a => a[0] === "run").at(-1), "external");
  assert.doesNotMatch(JSON.stringify(await calls()) + backup.stderr, /synthetic-external-secret/u);
});

test("restore accepts only an explicit immutable local ID and never creates a volume for missing images", posixOnly, async (t) => {
  const { destination, run, calls } = await fixture(t);
  const backup = run("normal", "backup-container", "cortex", destination);
  assert.equal(backup.status, 0, backup.stderr);
  const archive = backup.stdout.trim();
  for (const ref of ["latest", "sha256:abc", "sha256:" + "A".repeat(64), "repo@sha256:" + "a".repeat(64), "--help"]) {
    assert.notEqual(run("normal", "restore-new", archive, ref).status, 0, ref);
  }
  for (const mode of ["missing-image", "invalid-resolved-image", "mismatched-resolved-image"]) {
    assert.notEqual(run(mode, "restore-new", archive, "sha256:" + "a".repeat(64)).status, 0, mode);
  }
  assert.ok((await calls()).every(a => !(a[0] === "volume" && a[1] === "create")));
});


test("remote contexts and direct remote hosts fail before any volume or image operation", posixOnly, async t => {
  const { source, destination, target, runWithDockerEnv, rawCalls, calls } = await fixture(t);
  const archive = join(destination, "trusted-fixture.tar.gz");
  assert.equal(spawnSync("tar", ["-C", source, "-czf", archive, "."]).status, 0);
  for (const [overrides, mode] of [
    [{ DOCKER_HOST: "tcp://fixture.invalid:2375" }, "normal"],
    [{ DOCKER_HOST: "ssh://fixture.invalid" }, "normal"],
    [{ DOCKER_CONTEXT: "chosen-remote" }, "remote-context"],
  ]) {
    for (const args of [["backup", "existing-volume", destination],
      ["backup-container", "cortex", destination], ["restore-new", archive]]) {
      const result = runWithDockerEnv(overrides, mode, ...args);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /local Unix-socket Docker endpoint/);
      assert.equal(result.stdout, "");
    }
  }
  assert.ok((await rawCalls()).every(args => args[0] === "context"));
  assert.deepEqual(await calls(), []);
  assert.deepEqual(await readdir(destination), ["trusted-fixture.tar.gz"]);
  assert.deepEqual(await readdir(target), []);
});

test("a direct rootless socket is pinned; explicit context wins over a conflicting host", posixOnly, async t => {
  const { destination, runWithDockerEnv, rawCalls, target, files } = await fixture(t);
  const rootless = "unix:///run/user/1000/docker.sock";
  const backup = runWithDockerEnv({ DOCKER_HOST: rootless, FIXTURE_SOCKET: rootless }, "normal",
    "backup", "existing-volume", destination);
  assert.equal(backup.status, 0, backup.stderr);
  const first = await rawCalls();
  assert.ok(first.length && first.every(a => a[0] === "--host" && a[1] === rootless));
  const archive = backup.stdout.trim();
  const pinned = (await readFile(join(dirname(archive), "image-id"), "utf8")).trim();
  const restore = runWithDockerEnv({ DOCKER_CONTEXT: "specified-local", DOCKER_HOST: "tcp://fixture.invalid:2375" },
    "normal", "restore-new", archive, pinned);
  assert.equal(restore.status, 0, restore.stderr);
  const rest = (await rawCalls()).slice(first.length);
  assert.deepEqual(rest.filter(a => a[0] === "context"), [
    ["context", "show"],
    ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}", "specified-local"],
  ]);
  assert.ok(rest.filter(a => a[0] !== "context").every(a => a[0] === "--host" && a[1] === "unix:///fixture.sock"));
  assert.deepEqual(rest.find(a => a[2] === "image").slice(2), ["image", "inspect", "--format", "{{.Id}}", pinned]);
  for (const [path, content] of Object.entries(files)) assert.equal(await readFile(join(target, path), "utf8"), content);
});

test("a writer observed after tar leaves a valid but unpublished archive that restore must refuse", posixOnly, async (t) => {
  const { destination, target, run, calls, rawCalls } = await fixture(t);
  const result = run("restarted", "backup-container", "cortex", destination);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /during the snapshot/u);
  assert.equal(result.stdout, "");
  const [subdir] = await readdir(destination);
  assert.deepEqual(await readdir(join(destination, subdir)), ["data.tar.gz.part"]);
  const invocations = await calls();
  assert.equal(invocations.filter(a => a[0] === "run").length, 1);
  assert.equal(invocations.filter(a => a[0] === "ps").length, 2);

  // A successful tar/gzip check is not proof that the source remained
  // quiescent. This is a real, structurally valid synthetic archive, but the
  // backup rejected it and never published the final name.
  const partial = join(destination, subdir, "data.tar.gz.part");
  assert.equal(spawnSync("gzip", ["-t", partial]).status, 0);
  assert.equal(spawnSync("tar", ["-tzf", partial]).status, 0);
  const before = await rawCalls();
  const restore = run("normal", "restore-new", partial);
  assert.notEqual(restore.status, 0, "an unpublished partial must never be restored by this helper");
  assert.match(restore.stderr, /unpublished.*partial/i);
  assert.equal(restore.stdout, "");
  // Refuse even before selecting a daemon or allocating an empty volume.
  assert.deepEqual(await rawCalls(), before);
  assert.deepEqual(await readdir(target), []);
});


test("missing, empty, malformed or linked sidecar never yields a successful default snapshot or restore", posixOnly, async (t) => {
  const { source, destination, target, files, run } = await fixture(t);
  const key = join(source, "authpad.db.key");
  for (const state of ["missing", "empty", "malformed", "noncanonical-base64", "oversized", "symlink"]) {
    await rm(key, { force: true });
    if (state === "empty") await writeFile(key, "");
    if (state === "malformed") await writeFile(key, "not the key");
    if (state === "oversized") await writeFile(key, " ".repeat(4096) + files["authpad.db.key"]);
    if (state === "noncanonical-base64") await writeFile(key, "A".repeat(42) + "B=");
    if (state === "symlink") {
      await writeFile(join(source, "synthetic-key-target"), files["authpad.db.key"]);
      await symlink("synthetic-key-target", key);
    }
    const backup = run("normal", "backup", "existing-volume", destination);
    assert.notEqual(backup.status, 0, state);
    assert.equal(backup.stdout, "", state);
    assert.match(backup.stderr, /sidecar key/i, state);
    assert.doesNotMatch(backup.stderr, /not the key|A1A1A1A1/u);
    // A trusted, synthetic older archive may have the same incomplete layout.
    const archive = join(destination, state + ".tar.gz");
    assert.equal(spawnSync("tar", ["-C", source, "-czf", archive, "."]).status, 0);
    const restore = run("normal", "restore-new", archive);
    assert.notEqual(restore.status, 0, state);
    assert.equal(restore.stdout, "", state);
    assert.match(restore.stderr, /sidecar key/i, state);
    assert.doesNotMatch(restore.stderr, /not the key|A1A1A1A1/u);
    for (const file of await readdir(target)) await rm(join(target, file), { recursive: true, force: true });
  }
});

test("explicit external-key deployments stay recoverable without sending the secret", posixOnly, async (t) => {
  const { source, destination, target, run, runWithKeySource, calls } = await fixture(t);
  await rm(join(source, "authpad.db.key"));
  const invalid = runWithKeySource("anything-else", "normal", "backup", "existing-volume", destination);
  assert.notEqual(invalid.status, 0);
  const backup = runWithKeySource("external", "normal", "backup", "existing-volume", destination);
  assert.equal(backup.status, 0, backup.stderr);
  assert.match(backup.stderr, /cannot verify it/u);
  const archive = backup.stdout.trim();
  const restore = runWithKeySource("external", "normal", "restore-new", archive);
  assert.equal(restore.status, 0, restore.stderr);
  assert.match(restore.stderr, /cannot verify it/u);
  assert.ok(!(await readdir(target)).includes("authpad.db.key"));
  assert.ok((await calls()).filter(a => a[0] === "run").every(a => a.at(-1) === "external"));
  assert.doesNotMatch(JSON.stringify(await calls()) + backup.stderr + restore.stderr, /synthetic-external-secret/u);
});

test("default sidecar accepts both key encodings with surrounding ASCII whitespace", posixOnly, async (t) => {
  const { source, destination, target, run } = await fixture(t);
  for (const key of ["Aa".repeat(32), Buffer.alloc(32, 0xaa).toString("base64")]) {
    const value = " \t\r\n" + key + "\n\t ";
    await writeFile(join(source, "authpad.db.key"), value);
    const backup = run("normal", "backup", "existing-volume", destination);
    assert.equal(backup.status, 0, backup.stderr);
    const restore = run("normal", "restore-new", backup.stdout.trim());
    assert.equal(restore.status, 0, restore.stderr);
    assert.equal(await readFile(join(target, "authpad.db.key"), "utf8"), value);
    for (const file of await readdir(target)) await rm(join(target, file), { recursive: true, force: true });
  }
});

test("restore rejects a nonempty archive containing an empty control database", posixOnly, async (t) => {
  const { source, destination, run } = await fixture(t);
  await writeFile(join(source, "authpad.db"), "");
  assert.notEqual(run("normal", "backup", "existing-volume", destination).status, 0);
  const archive = join(destination, "empty-db.tar.gz");
  assert.equal(spawnSync("tar", ["-C", source, "-czf", archive, "."]).status, 0);
  const restore = run("normal", "restore-new", archive);
  assert.notEqual(restore.status, 0);
  assert.equal(restore.stdout, "");
  assert.match(restore.stderr, /nonempty regular authpad.db/u);
});

test("runtime image carries only the backup script and the runbook executes the copy on the host", async () => {
  const dockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
  const runtime = dockerfile.split("FROM alpine AS runtime")[1];
  assert.ok(runtime, "runtime image stage");
  assert.match(runtime, /^COPY scripts\/volume-snapshot\.sh \/usr\/local\/share\/nodarc\/volume-snapshot\.sh$/m);
  assert.match(runtime, /^USER app$/m);
  assert.doesNotMatch(runtime, /docker\.sock|apk --no-cache add[^\n]*docker/u);
  const deploy = await readFile(new URL("../DEPLOY.md", import.meta.url), "utf8");
  assert.match(deploy, /runs on the Docker host/);
  assert.match(deploy, /docker cp nodarc:\/usr\/local\/share\/nodarc\/volume-snapshot\.sh \.\/volume-snapshot\.sh &&/);
});

// Evaluate the exact template captured at the public shell entry point, not a
// JavaScript reimplementation. Docker's template "split" maps to strings.Split.
// Docker itself is not required; the input is synthetic container metadata.
test("stopped-container formatter redacts settings and rejects non-default application storage", posixOnly, async t => {
  const compiler = spawnSync("go", ["version"], { encoding: "utf8" });
  if (compiler.status !== 0 || !compiler.stdout?.startsWith("go version go")) {
    t.skip("Go compiler unavailable"); return;
  }
  const { destination, run, calls } = await fixture(t);
  const result = run("normal", "backup-container", "cortex", destination);
  assert.equal(result.status, 0, result.stderr);
  const format = (await calls()).find(args => args[0] === "container")[3];
  const dir = await mkdtemp(join(tmpdir(), "nodarc-inspect-format-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "main.go");
  await writeFile(source, `package main
import ("encoding/json"; "os"; "strings"; "text/template")
func main() {
 var data map[string]interface{}
 if err := json.NewDecoder(os.Stdin).Decode(&data); err != nil { panic(err) }
 t := template.Must(template.New("inspect").Option("missingkey=error").Funcs(template.FuncMap{"split": strings.Split}).Parse(os.Args[1]))
 if err := t.Execute(os.Stdout,data); err != nil { panic(err) }
}`);
  const binary = join(dir, "inspect");
  const build = spawnSync("go", ["build", "-p", "2", "-o", binary, source], {
    env: { ...process.env, GOENV: "off", GOWORK: "off", GO111MODULE: "off", GOPROXY: "off", GOTOOLCHAIN: "local" }, encoding: "utf8",
  });
  assert.equal(build.status, 0, build.stderr);
  const db = "SQLITE_URI=sqlite:///data/authpad.db", secret = "synthetic-never-log=private";
  for (const [env, expected] of [
    [[db], "default"], [[db, "BLOB_DIR=/data/blobs", "CORTEX_ORG_DIR=/data/orgs"], "default"],
    [[db, "BLOB_DIR="], "default"], [[], "custom"], [["SQLITE_URI="], "custom"],
    [["SQLITE_URI=sqlite::memory:"], "custom"], [[db, "SQLITE_URI=sqlite:///different"], "custom"],
    [[db, "BLOB_DIR=/storage/" + secret], "custom"], [[db, "CORTEX_ORG_DIR=relative"], "custom"],
    [[db, "CORTEX_ORG_DIR="], "custom"], [[db, "BLOB_DIR=/data/blobs/../other"], "custom"],
  ]) {
    const data = { Config: { Env: [...env, "ADMIN_PASSWORD=" + secret] }, State: { Status: "exited" },
      Image: "pinned", Mounts: [{ Type: "volume", Destination: "/data", Name: "volume" }] };
    const verdict = spawnSync(binary, [format], { input: JSON.stringify(data), encoding: "utf8" });
    assert.equal(verdict.status, 0, verdict.stderr);
    assert.equal(verdict.stdout, "exited " + expected + " sidecar pinned volume");
    assert.equal(verdict.stderr, "");
  }
  // Evaluate the actual Go formatter, including a configured empty value
  // and a value containing '='. Only the presence verdict may leave Docker.
  for (const value of ["", secret, "A".repeat(43) + "="]) {
    const data = { Config: { Env: [db, "CORTEX_DATA_KEY=" + value, "ADMIN_PASSWORD=" + secret] },
      State: { Status: "exited" }, Image: "pinned", Mounts: [{ Type: "volume", Destination: "/data", Name: "volume" }] };
    const verdict = spawnSync(binary, [format], { input: JSON.stringify(data), encoding: "utf8" });
    assert.equal(verdict.status, 0, verdict.stderr);
    assert.equal(verdict.stdout, "exited default external pinned volume");
    assert.equal(verdict.stderr, "");
  }
});
