import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const dockerignore = new URL("../.dockerignore", import.meta.url);
const gitignore = new URL("../.gitignore", import.meta.url);
const privatePaths = [
  ".env", ".env.production", ".envrc", "nested/app/.env", "nested/app/.env.local",
  "nested/app/.env.production", "nested/app/.envrc", "nested/seed_users.json",
  "authpad.db.key", "rustpad-server/private/state.key", "nested/tls/private.pem",
  "nested/tls/credentials.p12", "nested/tls/credentials.pfx",
  "nested/db/authpad.db", "nested/db/authpad.db-wal", "nested/db/authpad.db-shm",
  "nested/db/authpad.db-journal", "nested/db/team.sqlite", "nested/db/team.sqlite-wal",
  "nested/db/team.sqlite-shm", "nested/db/team.sqlite-journal", "nested/db/team.sqlite3",
  "nested/db/team.sqlite3-wal", "nested/db/team.sqlite3-shm", "nested/db/team.sqlite3-journal",
  "data/blob-object", "blobs/hash", "orgs/tenant.db", "rustpad-server/data/blob-object",
  "rustpad-server/blobs/hash", "rustpad-server/orgs/tenant.db",
  "nested/cortex-volume.synthetic/image-id", "nested/copied/data.tar.gz",
  "nested/copied/data.tar.gz.part", "nested/nodarc-export-2026-01-01.zip",
  "nested/nodarc-org-1-2026-01-01.zip", "nodarc-backups/private-note",
  "archive/private-note", "graphify-out/private-note", ".freebuff/private-note",
  "REASERCH/private-note", ".qoder/worktree/.env.example",
  "rustpad-wasm/pkg/stale-local-wasm.js", "rustpad-wasm/target/local-output",
  "rustpad-server/target/local-output",
];
const publicPaths = [
  "src/App.tsx", "public/demo.svg", "tests/fixtures/synthetic.txt", "LICENSE",
  "Cargo.toml", "Cargo.lock", "package.json", "package-lock.json",
  "rustpad-server/src/main.rs", "rustpad-server/migrations/45_session_token_digest.sql",
  "rustpad-wasm/src/lib.rs", "scripts/volume-snapshot.sh", "scripts/check-readiness.sh",
  ".env.example", "nested/.env.sample", "rustpad-server/.env.template",
];
const dockerPatterns = [
  "**/.env", "**/.env.*", "**/.envrc", "!**/.env.example", "!**/.env.sample", "!**/.env.template",
  "**/seed_users.json", "**/*.key", "**/*.pem", "**/*.p12", "**/*.pfx",
  ...["db", "sqlite", "sqlite3"].flatMap(ext => ["", "-journal", "-wal", "-shm"].map(suffix => `**/*.${ext}${suffix}`)),
  "/data", "/blobs", "/orgs", "/rustpad-server/data", "/rustpad-server/blobs", "/rustpad-server/orgs",
  "/nodarc-backups", "**/cortex-volume.*", "**/data.tar.gz", "**/data.tar.gz.part",
  "**/nodarc-export*.zip", "**/nodarc-org-*.zip", "/graphify-out", "/archive", "/.freebuff",
  "/REASERCH", "/.qoder", "/rustpad-wasm/pkg", "/rustpad-wasm/target", "/rustpad-server/target",
];

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nodarc-build-context-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = join(root, "context");
  await mkdir(context);
  for (const path of [...privatePaths, ...publicPaths]) {
    const filename = join(context, path);
    await mkdir(dirname(filename), { recursive: true });
    // Every byte in this build context is synthetic and harmless.
    await writeFile(filename, publicPaths.includes(path) ? "public fixture\n" : "private fixture\n");
  }
  await writeFile(join(context, ".dockerignore"), await readFile(dockerignore));
  await writeFile(join(context, ".gitignore"), await readFile(gitignore));
  return { root, context };
}

test("Docker ignore rules explicitly cover sensitive local artifacts recursively", async () => {
  const lines = (await readFile(dockerignore, "utf8")).split(/\r?\n/u).map(s => s.trim());
  for (const pattern of dockerPatterns) assert.ok(lines.includes(pattern), `missing ${pattern}`);
  assert.ok(lines.indexOf("**/.env.*") < lines.indexOf("!**/.env.example"));
  assert.ok(lines.indexOf("!**/.env.example") < lines.indexOf("/.qoder"),
    "private scratch directories override the public-example exception");
});

test("Git ignores synthetic local data, credentials and backups but not source or public examples", {
  skip: process.platform === "win32" && "Fixture uses the Unix Git no-config runtime",
}, async t => {
  const { root, context } = await fixture(t);
  const env = {
    PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: root,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const init = spawnSync("git", ["init", "--quiet", "--template=", context], { env, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const checked = spawnSync("git", ["check-ignore", "--no-index", "--stdin", "-z"], {
    cwd: context, env, encoding: "utf8", input: [...privatePaths, ...publicPaths].join("\0") + "\0",
  });
  assert.equal(checked.status, 0, checked.stderr);
  assert.deepEqual(checked.stdout.split("\0").filter(Boolean).sort(), [...privatePaths].sort());
});

test("a disposable real Docker context excludes private fixtures without excluding the public files", {
  skip: process.env.GITHUB_ACTIONS !== "true" && "Run real scratch-image context export on the disposable hosted runner",
}, async t => {
  const { root, context } = await fixture(t);
  // Only synthetic files are sent and no container, image pull, registry push,
  // credentials or real deployment mount is used. Refuse remote endpoints.
  const discovery = spawnSync("docker", ["context", "show"], { encoding: "utf8", timeout: 10_000 });
  assert.equal(discovery.status, 0, discovery.stderr);
  const endpoint = spawnSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}", discovery.stdout.trim()], {
    encoding: "utf8", timeout: 10_000,
  });
  assert.equal(endpoint.status, 0, endpoint.stderr);
  assert.match(endpoint.stdout.trim(), /^unix:\/\/\//u);
  const env = { ...process.env, DOCKER_BUILDKIT: "1" };
  delete env.DOCKER_HOST;
  delete env.DOCKER_CONTEXT;
  delete env.BUILDX_BUILDER;
  await writeFile(join(context, "Dockerfile"), "FROM scratch\nCOPY . /probe/\n");
  const output = join(root, "export");
  const result = spawnSync("docker", ["--host", endpoint.stdout.trim(), "build",
    "--no-cache", "--pull=false", "--network", "none",
    "--output", `type=local,dest=${output}`, context], {
    env, encoding: "utf8", timeout: 120_000, maxBuffer: 2 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  for (const path of publicPaths) assert.equal(await readFile(join(output, "probe", path), "utf8"), "public fixture\n", path);
  for (const path of privatePaths) {
    await assert.rejects(stat(join(output, "probe", path)), { code: "ENOENT" }, path);
  }
});
