import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { publishSmokedImage, prepareSmokedPackage, preparedPackageSummary } from "./publish-smoked-image.mjs";

const id = "sha256:" + "a".repeat(64), digest = "sha256:" + "b".repeat(64), sha = "c".repeat(40);
const env = { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: "AnshRoshan/Nodarc", GITHUB_SHA: sha, TESTED_IMAGE_ID: id,
  GITHUB_RUN_ATTEMPT: "1", NODARC_PUBLISH: "true", NODARC_PREPARE_PACKAGE: "false" };
const setupEnv = { ...env, NODARC_PUBLISH: "false", NODARC_PREPARE_PACKAGE: "true" };
const name = "ghcr.io/anshroshan/nodarc", tag = "sha-" + sha;

function fixture(override = {}) {
  const calls = [];
  const docker = args => {
    calls.push(args);
    if (args[1] === "push") {
      const t = args[2].split(":").at(-1);
      const result = override[t];
      if (result instanceof Error) throw result;
      return result ?? `layer: Pushed\n${t}: digest: ${digest} size: 1234\n`;
    }
    return "";
  };
  const verify = async (r, d) => {
    calls.push(["anonymous", r, d]);
    if (override.verifyError) throw override.verifyError;
    return name + "@" + d;
  };
  return { calls, docker, verify };
}

test("push only the smoke-tested local ID; verify exact commit manifest before latest", async () => {
  const f = fixture();
  assert.equal(await publishSmokedImage(env, f.docker, f.verify), name + "@" + digest);
  assert.deepEqual(f.calls, [
    ["image","tag",id,name+":"+tag], ["image","push",name+":"+tag],
    ["anonymous", "AnshRoshan/Nodarc", digest],
    ["image","tag",id,name+":latest"], ["image","push",name+":latest"],
  ]);
});

test("canonical GitHub name and equivalent letter casing target the same lowercase GHCR image", async () => {
  const f = fixture();
  assert.equal(await publishSmokedImage({ ...env, GITHUB_REPOSITORY: "anshroshan/nodarc" }, f.docker, f.verify), name + "@" + digest);
  assert.deepEqual(f.calls[2], ["anonymous", "AnshRoshan/Nodarc", digest]);
});

test("first package setup pushes only the exact tested revision tag, without public verification or latest", () => {
  const f = fixture({ verifyError: new Error("the new package is private") });
  const ref = prepareSmokedPackage(setupEnv, f.docker);
  assert.equal(ref, name + "@" + digest);
  assert.deepEqual(f.calls, [
    ["image","tag",id,name+":"+tag], ["image","push",name+":"+tag],
  ]);
  const summary = preparedPackageSummary(ref);
  assert.match(summary, /public access has NOT been verified/);
  assert.ok(summary.includes(ref));
  assert.match(summary, /not a verified install reference/);
  assert.match(summary, /No latest tag was updated/);
  assert.match(summary, /owner must open the nodarc package settings.*visibility is Public/);
  assert.match(summary, /fresh main build-image workflow with publish enabled and prepare_package disabled/);
  assert.match(summary, /may have a different digest.*anonymous verification before latest/);
  assert.doesNotMatch(summary, /Publicly readable|docker pull|immutable tag/i);
});

test("prepare CLI writes the observed digest and owner instruction, not a release summary", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "nodarc-prepare-package-test-"));
  try {
    const log = join(dir, "docker.log"), summary = join(dir, "summary.md");
    // Only this fake Docker is available on PATH. No registry, credentials or
    // real image operations are involved, including when the inputs are wrong.
    writeFileSync(join(dir, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "$MOCK_LOG"
case "$1:$2" in
  image:tag) exit 0 ;;
  image:push) printf '%s: digest: %s size: 1234\\n' "\${3##*:}" "$MOCK_DIGEST" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    const entry = fileURLToPath(new URL("./publish-smoked-image.mjs", import.meta.url));
    const run = (flags, options = {}) => spawnSync(process.execPath, [entry, ...flags], {
      env: { ...setupEnv, ...options, PATH: dir, MOCK_LOG: log,
        MOCK_DIGEST: digest, GITHUB_STEP_SUMMARY: summary }, encoding: "utf8",
    });
    const prepared = run(["--prepare-package"]);
    assert.equal(prepared.status, 0, prepared.stderr);
    const called = readFileSync(log, "utf8");
    assert.equal(called, `image tag ${id} ${name}:${tag}\nimage push ${name}:${tag}\n`);
    const content = readFileSync(summary, "utf8");
    assert.equal(content, preparedPackageSummary(name + "@" + digest));
    for (const bad of [
      run(["--prepare-package"], {NODARC_PUBLISH: "true"}),
      run(["--prepare-package"], {GITHUB_RUN_ATTEMPT: "2"}),
      run([]),
      run(["--prepare-package", "--unexpected"]),
    ]) assert.notEqual(bad.status, 0);
    assert.equal(readFileSync(log, "utf8"), called);
    assert.equal(readFileSync(summary, "utf8"), content);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test("wrong event, branch, repository, revision or missing smoke ID never touches Docker", async () => {
  for (const bad of [{ GITHUB_EVENT_NAME: "push" }, { GITHUB_REF: "refs/heads/test" },
    { GITHUB_REPOSITORY: "../test" }, { GITHUB_REPOSITORY: "AnshRoshan/Nodarc-extra" }, { GITHUB_REPOSITORY: "AnshRoshan/cortex" }, { GITHUB_REPOSITORY: "Example/Nodarc" }, { GITHUB_SHA: "short" }, { TESTED_IMAGE_ID: "nodarc:local" }]) {
    const f = fixture();
    await assert.rejects(publishSmokedImage({ ...env, ...bad }, f.docker, f.verify));
    assert.throws(() => prepareSmokedPackage({ ...setupEnv, ...bad }, f.docker));
    assert.deepEqual(f.calls, []);
  }
});

test("both modes fail closed for reruns, missing/ambiguous options or the other mode's flags", async () => {
  for (const bad of [{GITHUB_RUN_ATTEMPT: "2"}, {GITHUB_RUN_ATTEMPT: undefined},
    {NODARC_PUBLISH: undefined}, {NODARC_PREPARE_PACKAGE: undefined},
    {NODARC_PUBLISH: "true", NODARC_PREPARE_PACKAGE: "true"},
    {NODARC_PUBLISH: "false", NODARC_PREPARE_PACKAGE: "false"},
    {NODARC_PUBLISH: "TRUE"}, {NODARC_PREPARE_PACKAGE: "TRUE"}]) {
    const f = fixture();
    await assert.rejects(publishSmokedImage({ ...env, ...bad }, f.docker, f.verify));
    assert.throws(() => prepareSmokedPackage({ ...setupEnv, ...bad }, f.docker));
    assert.deepEqual(f.calls, []);
  }
  const f = fixture();
  await assert.rejects(publishSmokedImage(setupEnv, f.docker, f.verify));
  assert.throws(() => prepareSmokedPackage(env, f.docker));
  assert.deepEqual(f.calls, []);
});

test("package setup fails on push denial or missing/malformed/ambiguous digest and never touches latest", () => {
  const good = `${tag}: digest: ${digest} size: 1234\n`;
  for (const failure of [new Error("denied: write_package"), "", good+good,
    good.replace(tag, "other-tag"), good.replace(digest, "sha256:bad")]) {
    const f = fixture({ [tag]: failure });
    assert.throws(() => prepareSmokedPackage(setupEnv, f.docker));
    assert.deepEqual(f.calls, [
      ["image","tag",id,name+":"+tag], ["image","push",name+":"+tag],
    ]);
  }
});

test("denial, missing/ambiguous/malformed digest or anonymous failure stops before latest", async () => {
  const good = `${tag}: digest: ${digest} size: 1234\n`;
  for (const overrides of [{ [tag]: new Error("denied: write_package") }, { [tag]: "" },
    { [tag]: good + good }, { [tag]: good.replace(tag, "other-tag") },
    { [tag]: good.replace(digest,"sha256:bad") }, { verifyError: new Error("denied") }]) {
    const f = fixture(overrides);
    await assert.rejects(publishSmokedImage(env, f.docker, f.verify));
    assert.ok(!f.calls.some(call => call.at(-1) === name + ":latest"));
  }
});

test("a failed latest push or a digest mismatch fails the release", async () => {
  for (const latest of [new Error("denied"), `latest: digest: ${id} size: 1234\n`]) {
    const f = fixture({ latest });
    await assert.rejects(publishSmokedImage(env, f.docker, f.verify));
  }
});

test("workflow separates read-only normal builds from mutually exclusive package-writing jobs", () => {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const w = read("../.github/workflows/ci.yml");
  const a = read("../.github/actions/build-smoke-image/action.yml");
  const [normal, release, setup] = w.split(/^  (?:publish|prepare-package):$/m);
  assert.match(normal, /publish:\n\s+description: [^\n]+\n\s+type: boolean\n\s+default: false/);
  assert.match(normal, /prepare_package:\n\s+description: [^\n]+\n\s+type: boolean\n\s+default: false/);
  assert.match(normal, /permissions:\s+contents: read/);
  assert.match(normal, /if: github.event_name == 'push' \|\| \(!inputs.publish && !inputs.prepare_package\)/);
  assert.match(normal, /if: github.event_name == 'workflow_dispatch' && \(inputs.publish \|\| inputs.prepare_package\) && \(github.repository != 'AnshRoshan\/Nodarc' \|\| github.ref != 'refs\/heads\/main' \|\| \(inputs.publish && inputs.prepare_package\)\)[\s\S]+exit 1/);
  assert.doesNotMatch(normal, /packages: write|login-action|publish-smoked-image/);
  assert.match(release, /if: github.event_name == 'workflow_dispatch' && inputs.publish && !inputs.prepare_package && github.repository == 'AnshRoshan\/Nodarc' && github.ref == 'refs\/heads\/main'/);
  assert.match(setup, /if: github.event_name == 'workflow_dispatch' && inputs.prepare_package && !inputs.publish && github.repository == 'AnshRoshan\/Nodarc' && github.ref == 'refs\/heads\/main'/);
  for (const job of [release, setup]) {
    assert.match(job, /permissions:\s+contents: read\s+packages: write/);
    assert.match(job, /group: nodarc-publish-image-main\n\s+cancel-in-progress: false/);
    assert.match(job, /if: github.run_attempt != '1'[\s\S]+exit 1[\s\S]+id: tested/);
    assert.match(job, /id: tested[\s\S]+build-smoke-image[\s\S]+login-action[\s\S]+steps.tested.outputs.image-id[\s\S]+publish-smoked-image/);
    assert.ok(job.includes("NODARC_PUBLISH: ${{ inputs.publish && 'true' || 'false' }}"));
    assert.ok(job.includes("NODARC_PREPARE_PACKAGE: ${{ inputs.prepare_package && 'true' || 'false' }}"));
    assert.equal((job.match(/uses: \.\/\.github\/actions\/build-smoke-image/g) ?? []).length, 1);
    assert.equal((job.match(/secrets\.GITHUB_TOKEN/g) ?? []).length, 1);
  }
  assert.match(release, /run: node scripts\/publish-smoked-image\.mjs$/m);
  assert.match(setup, /run: node scripts\/publish-smoked-image\.mjs --prepare-package$/m);
  assert.match(a, /platforms: linux\/amd64[\s\S]+load: true\s+push: false/);
  assert.match(a, /sh scripts\/smoke-local-image.sh "\$image_id"[\s\S]+GITHUB_OUTPUT/);
  assert.doesNotMatch(w+a, /continue-on-error: true/);
});

test("showcase publication uses the canonical Nodarc repository and main guards", () => {
  const w = readFileSync(new URL("../.github/workflows/nodarc-showcase-pages.yml", import.meta.url), "utf8");
  assert.match(w, /github\.repository != 'AnshRoshan\/Nodarc' \|\| github\.ref != 'refs\/heads\/main'[\s\S]+exit 1/);
  assert.equal((w.match(/github\.repository == 'AnshRoshan\/Nodarc' && github\.ref == 'refs\/heads\/main' && inputs\.publish/g) ?? []).length, 2);
  assert.match(w, /permissions:\s+contents: read\s+pages: write\s+id-token: write/);
});
