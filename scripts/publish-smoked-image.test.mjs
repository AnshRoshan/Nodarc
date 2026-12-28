import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { publishSmokedImage } from "./publish-smoked-image.mjs";

const id = "sha256:" + "a".repeat(64), digest = "sha256:" + "b".repeat(64), sha = "c".repeat(40);
const env = { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: "AnshRoshan/Nodarc", GITHUB_SHA: sha, TESTED_IMAGE_ID: id };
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

test("wrong event, branch, repository, revision or missing smoke ID never touches Docker", async () => {
  for (const bad of [{ GITHUB_EVENT_NAME: "push" }, { GITHUB_REF: "refs/heads/test" },
    { GITHUB_REPOSITORY: "../test" }, { GITHUB_REPOSITORY: "AnshRoshan/Nodarc-extra" }, { GITHUB_REPOSITORY: "AnshRoshan/cortex" }, { GITHUB_REPOSITORY: "Example/Nodarc" }, { GITHUB_SHA: "short" }, { TESTED_IMAGE_ID: "nodarc:local" }]) {
    const f = fixture();
    await assert.rejects(publishSmokedImage({ ...env, ...bad }, f.docker, f.verify));
    assert.deepEqual(f.calls, []);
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

test("workflow separates read-only normal builds from explicit write-enabled releases", () => {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const w = read("../.github/workflows/ci.yml");
  const a = read("../.github/actions/build-smoke-image/action.yml");
  assert.match(w, /type: boolean\s+default: false/);
  const [normal, release] = w.split(/^  publish:$/m);
  assert.match(normal, /permissions:\s+contents: read/);
  assert.match(normal, /if: github.event_name == 'push' \|\| !inputs.publish/);
  assert.match(normal, /github.repository != 'AnshRoshan\/Nodarc' \|\| github.ref != 'refs\/heads\/main'\)[\s\S]+exit 1/);
  assert.doesNotMatch(normal, /packages: write|login-action|publish-smoked-image/);
  assert.match(release, /if: github.event_name == 'workflow_dispatch' && inputs.publish && github.repository == 'AnshRoshan\/Nodarc' && github.ref == 'refs\/heads\/main'/);
  assert.match(release, /packages: write/);
  assert.match(release, /cancel-in-progress: false/);
  assert.match(release, /if: github.run_attempt != '1'[\s\S]+exit 1[\s\S]+id: tested/);
  assert.match(release, /id: tested[\s\S]+build-smoke-image[\s\S]+login-action[\s\S]+steps.tested.outputs.image-id[\s\S]+publish-smoked-image/);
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
