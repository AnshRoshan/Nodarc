import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { observePeerStates } from "./direct-peer-observation.mjs";

const workflow = await readFile(new URL("../.github/workflows/isolated-direct-peer-smoke.yml", import.meta.url), "utf8");
const wrapper = await readFile(new URL("./run-direct-peer-browser-smoke.sh", import.meta.url), "utf8");
const driver = await readFile(new URL("./direct-peer-browser-smoke.mjs", import.meta.url), "utf8");
test("browser diagnostic is explicit main-only, standard hosted and not a repository/registry write", () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:\n\npermissions:\n  contents: read\n/m);
  assert.match(workflow, /github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /runs-on: ubuntu-24\.04/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /playwright@1\.62\.1 esbuild@0\.25\.12/);
  assert.doesNotMatch(workflow, /^\s*(?:push|pull_request|schedule|packages):|upload-artifact|secrets\./m);
});

test("runtime requires a new disconnected namespace and never falls back to normal networking", () => {
  assert.match(wrapper, /sudo -n unshare --net/);
  assert.match(wrapper, /ip link add cx-fixture-a type veth peer name cx-fixture-b/);
  assert.match(wrapper, /ip route show default/);
  assert.match(wrapper, /ip -6 route show default/);
  assert.match(wrapper, /runuser -u/);
  assert.match(driver, /namespace === process\.env\.CORTEX_PEER_ISOLATED_NS/);
  assert.match(driver, /browser\.newContext\(\{acceptDownloads:false\}\)/);
  assert.match(driver, /\["host","host"\]/);
  assert.match(driver, /process\.exitCode=1/);
});

test("runner temporary directories are resolved in steps, never job environment", () => {
  // GitHub context availability excludes runner from jobs.<job_id>.env.
  // A syntactically valid YAML file can otherwise be rejected before any job.
  const boundary = workflow.indexOf("    steps:\n");
  assert.ok(boundary > 0);
  assert.doesNotMatch(workflow.slice(0, boundary), /runner\.temp/);
  const steps = workflow.slice(boundary);
  for (const name of ["Install pinned browser fixture tooling","Run actual isolated browser peers"]) {
    const step = steps.split("      - name: " + name + "\n")[1]?.split("\n      - ")[0];
    assert.ok(step, name);
    assert.match(step, /^        env:\n          CORTEX_PEER_DEPS: \$\{\{ runner\.temp \}\}\/cortex-peer-deps\n          PLAYWRIGHT_BROWSERS_PATH: \$\{\{ runner\.temp \}\}\/cortex-peer-browsers$/m);
  }
});


test("diagnostic waits for the periodic incoming snapshot rather than relying on a single refresh", async () => {
  const waiting = { state: "waiting" };
  const idle = [waiting, { state: "idle" }];
  const incoming = [waiting, { state: "incoming" }];
  let reads = 0;
  const result = await observePeerStates(async () => ++reads === 3 ? incoming : idle,
    a => a[0].state === "waiting" && a[1].state === "incoming",
    { intervalMs: 1, timeoutMs: 1000 });
  assert.equal(result, incoming);
  assert.equal(reads, 3);
  assert.doesNotMatch(driver, /invoke\(1,"refresh"\)/);
});

test("diagnostic returns failed/closed or timed-out observation without treating it as successful", async () => {
  const predicate = a => a[0].state === "sent" && a[1].state === "received";
  for (const [states, timeoutMs] of [[[{ state: "waiting" }, { state: "failed" }],1000],
    [[{ state: "closed" }, { state: "incoming" }],1000], [[{ state: "waiting" }, { state: "idle" }],0]]) {
    let reads = 0;
    const result = await observePeerStates(async () => {
      assert.equal(++reads, 1, "terminal or expired observation must stop reading");
      return states;
    }, predicate, { intervalMs: 1, timeoutMs });
    assert.equal(result, states);
    assert.equal(predicate(result), false);
  }
});

test("both consent directions and the acceptance, observation, and transfer failure stages are explicit", () => {
  assert.match(driver, /stage="unconsented offer";\s*await assert\.rejects\(invoke\(0,"invite","not-consented"\),\/explicit consent\/\)/);
  assert.match(driver, /stage="unconsented acceptance";\s*await offerFixture\(\);\s*await assert\.rejects\(invoke\(1,"accept","not-consented"\),\/explicit consent\/\)/);
  assert.match(driver, /assert\.equal\(counts\.accept,0\); assert\.equal\(counts\.signal,0\);\s*assert\.ok\(\(await diagnostics\(\)\)\.every\(x=>x\.peers===0\)\)/);
  assert.match(driver, /stage="offer observation";[\s\S]*?stage="explicit acceptance";[\s\S]*?stage="real peer transport";/);
});
