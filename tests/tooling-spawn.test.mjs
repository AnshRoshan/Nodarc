import assert from "node:assert/strict";
import test from "node:test";
import spawn from "cross-spawn";

// The build tooling uses cross-spawn transitively. These are harmless literal
// arguments to the current Node executable, not a shell or project command.
const values = ["project with spaces", 'quoted "name"', "ampersand & percent %", "नमस्ते"];
const args = ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...values];

test("build tooling preserves literal arguments through synchronous process spawning", () => {
  const result = spawn.sync(process.execPath, args, {encoding: "utf8", shell: false, timeout: 5000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), values);
  const failed = spawn.sync(process.execPath, ["-e", "process.exit(7)"], {shell: false, timeout: 5000});
  assert.ifError(failed.error);
  assert.equal(failed.status, 7);
});

test("asynchronous spawn reports the real process output and exit status", async () => {
  const child = spawn(process.execPath, args, {shell: false, timeout: 5000, stdio: ["ignore", "pipe", "pipe"]});
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (signal) reject(Error("Unexpected signal " + signal));
      else resolve(code);
    });
  });
  assert.equal(code, 0, stderr);
  assert.deepEqual(JSON.parse(stdout), values);
});
