import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const workflow = await readFile(new URL("../.github/workflows/isolated-image-smoke.yml", import.meta.url), "utf8");
const statements = workflow.split("\n").filter(line => !line.trimStart().startsWith("#")).join("\n");

test("isolated hosted image smoke is manually triggered on main with a standard read-only runner", () => {
  assert.match(statements, /^on:\n  workflow_dispatch:\n    inputs:\n      browser_e2e:[\s\S]*?type: boolean\n        required: true\n        default: false\n\npermissions:\n  contents: read\n/m);
  assert.match(statements, /if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main'/);
  assert.match(statements, /runs-on: ubuntu-24\.04/);
  assert.match(statements, /timeout-minutes: 45/);
  assert.match(statements, /persist-credentials: false/);
  assert.doesNotMatch(statements, /pull_request|workflow_run|schedule:|push:\s*\n|packages:|contents: write/);
});

test("the smoke job builds and loads once, never pushes or logs in, and uses the reviewed helper", () => {
  assert.equal((statements.match(/docker\/build-push-action@/g) ?? []).length, 1);
  assert.match(statements, /platforms: linux\/amd64\n\s+tags: nodarc:local\n\s+load: true\n\s+push: false\n\s+cache-from: type=gha/);
  assert.match(statements, /run: sh scripts\/smoke-local-image\.sh/);
  assert.doesNotMatch(statements, /docker\/login-action|upload-artifact|cache-to:|secrets\.|push: true/);
});

test("actual browser fixture is opt-in and uses step-scoped runner temporary directories", () => {
  const beforeSteps=statements.split("    steps:\n")[0];
  assert.doesNotMatch(beforeSteps,/runner\.temp/);
  assert.equal((statements.match(/if: inputs\.browser_e2e/g)??[]).length,3);
  assert.match(statements,/playwright@1\.62\.1/);
  assert.match(statements,/run: node scripts\/release-browser-e2e\.mjs/);
});
