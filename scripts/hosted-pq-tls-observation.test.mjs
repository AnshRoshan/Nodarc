import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const wrapper = await readFile(new URL("hosted-pq-tls-observation.sh", import.meta.url), "utf8");
const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const image = "sha256:" + "a".repeat(64);
const linux = { skip: process.platform !== "linux" && "Ubuntu-hosted Bash fixture" };

async function fixture(t, { versions = ["1.24.9", "1.25.14"], arg = image, mode = "success" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "nodarc-hosted-pq-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cache = join(dir, "runner tool cache");
  const summary = join(dir, "summary");
  const calls = join(dir, "calls");
  const script = join(dir, "hosted-pq-tls-observation.sh");
  const goPath = version => join(cache, "go", version, "x64", "bin", "go");
  for (const version of versions) {
    const bin = join(cache, "go", version, "x64", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(goPath(version), "#!/bin/sh\n" +
      '[ "$1" = version ] && [ "$GOTOOLCHAIN" = local ] && [ "$GOPROXY" = off ] || exit 9\n' +
      'printf "%s\\n" "go version go' + version + ' linux/amd64"\n', { mode: 0o700 });
  }
  await writeFile(script, wrapper);
  await writeFile(calls, "");
  await writeFile(join(dir, "isolated-pq-tls-smoke.sh"), [
    "#!/bin/sh",
    "set -eu",
    'printf "%s\\n" "$1" "$GO" "$GOTOOLCHAIN" "$GOPROXY" "$GOSUMDB" "$GOENV" "$GOWORK" > "$CALLS"',
    'case "$MODE" in',
    '  success) echo "synthetic full probe"; exit 0;;',
    '  partial) echo "synthetic partial observation"; exit 1;;',
    '  timeout) exit 124;;',
    'esac',
    "exit 9",
  ].join("\n"));
  // Execute the actual observation wrapper with a fake probe and compiler
  // cache. No Docker daemon, certificates or real TLS connection are used.
  const result = spawnSync("bash", [script, arg], {
    encoding: "utf8",
    timeout: 10000,
    env: { ...process.env, GITHUB_STEP_SUMMARY: summary, CALLS: calls, MODE: mode,
      RUNNER_TOOL_CACHE: cache, GO: goPath("1.24.9") },
  });
  return { ...result, summary: await readFile(summary, "utf8"), calls: await readFile(calls, "utf8"), goPath };
}

test("hosted observation is canonical main push only after the exact required image smoke", () => {
  const [normal, other] = workflow.split(/^  refuse-other-release-targets:$/m);
  assert.match(normal, /- id: tested\n\s+uses: \.\/\.github\/actions\/build-smoke-image\n[\s\S]+name: Observe optional embedded hybrid TLS\n\s+if: github\.event_name == 'push' && github\.repository == 'AnshRoshan\/Nodarc' && github\.ref == 'refs\/heads\/main'/);
  assert.match(normal, /REVIEWED_LOCAL_IMAGE_ID: \$\{\{ steps\.tested\.outputs\.image-id \}\}\n\s+run: bash scripts\/hosted-pq-tls-observation\.sh "\$REVIEWED_LOCAL_IMAGE_ID"/);
  assert.doesNotMatch(other, /hosted-pq-tls-observation|Observe optional embedded hybrid TLS/);
  assert.doesNotMatch(workflow, /continue-on-error: true|setup-go@/);
  assert.match(wrapper, /GO="\$selected_go" timeout --kill-after=10s 150s sh "\$script_dir\/isolated-pq-tls-smoke\.sh" "\$image"/);
});

test("full success uses the exact image ID and only a compatible cached Go binary", linux, async t => {
  const r = await fixture(t);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls.trim().split("\n"), [image, r.goPath("1.25.14"), "local", "off", "off", "off", "off"]);
  assert.match(r.stdout, /synthetic full probe/);
  assert.match(r.summary, /Full isolated fixture passed: TLS 1\.3 hybrid-only and mixed offers negotiated X25519MLKEM768/);
  assert.match(r.summary, /not post-quantum authentication, E2EE, or public production TLS/);
  assert.doesNotMatch(r.stdout, /::warning/);
});

test("a partial or timed-out probe never becomes a complete observation", linux, async t => {
  for (const [mode, status] of [["partial", 1], ["timeout", 124]]) {
    const r = await fixture(t, { mode });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.calls.startsWith(image));
    assert.match(r.stdout, /::warning title=Optional embedded TLS diagnostic::/);
    assert.match(r.summary, new RegExp("No complete hybrid TLS diagnostic pass\\. The isolated fixture exited " + status));
    assert.doesNotMatch(r.summary, /Full isolated fixture passed/);
    if (mode === "partial") assert.match(r.stdout, /synthetic partial observation/);
  }
});

test("old or absent tools and invalid image IDs skip the fixture, leaving an explicit no-evidence result", linux, async t => {
  for (const options of [{ versions: ["1.24.9"] }, { versions: [] }, { arg: "nodarc:local" }, { arg: "" }]) {
    const r = await fixture(t, options);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.calls, "");
    assert.match(r.summary, /No complete hybrid TLS diagnostic pass/);
    assert.doesNotMatch(r.summary, /Full isolated fixture passed/);
    assert.match(r.stdout, /::warning/);
  }
});
