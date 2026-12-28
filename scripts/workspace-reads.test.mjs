import assert from "node:assert/strict";
import test from "node:test";

import { WorkspaceReads, WorkspaceReadError, visibleWorkspace } from "../src/workspaceReads.ts";

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const detail = (id, files) => ({
  workspace: { id },
  files: files.map((fileId) => ({ id: fileId, workspace_id: id })),
});

function harness() {
  let visit = new WorkspaceReads(1);
  let snapshot = null;
  let tabs = [];
  const commits = [];
  const requests = [];
  const pendingStateUpdates = [];
  const fetch = (id) => {
    const request = { ...deferred(), id };
    requests.push(request);
    return request.promise;
  };
  return {
    requests,
    commits,
    display: () => visibleWorkspace(snapshot, visit),
    tabs: () => [...tabs],
    open: (id) => {
      tabs = [...tabs, id];
    },
    switchTo: (id) => {
      visit = new WorkspaceReads(id);
      tabs = [];
    },
    read: () => {
      const origin = visit;
      return origin.read(
        () => visit,
        fetch,
        (data, guard) => {
          pendingStateUpdates.push(() => {
            if (!guard()) return;
            snapshot = { visit: origin, detail: data };
            tabs = tabs.filter((id) => data.files.some((row) => row.id === id));
            commits.push(data.workspace.id);
          });
        },
        (guard) => {
          pendingStateUpdates.push(() => {
            if (!guard()) return;
            snapshot = null;
            commits.push("unavailable");
          });
        },
      );
    },
    flush: () => {
      for (const apply of pendingStateUpdates.splice(0)) apply();
    },
  };
}

test("A→B→A late reads and failures cannot replace current room or prune its open tabs", async () => {
  const ui = harness();
  const initial = ui.read();
  ui.requests[0].resolve(detail(1, [101]));
  await initial;
  ui.flush();
  assert.equal(ui.display().files[0].id, 101);

  const earlierA = ui.read();
  ui.switchTo(2);
  assert.equal(ui.display(), null);
  const oldB = ui.read();
  ui.switchTo(1);
  assert.equal(ui.display(), null, "first visit to A must not reappear");
  const newA = ui.read();
  ui.requests[3].resolve(detail(1, [102]));
  await newA;
  ui.flush();
  ui.open(102);
  ui.requests[1].resolve(detail(1, [101]));
  ui.requests[2].reject(new Error("old room failure"));
  await Promise.all([earlierA, oldB]);
  ui.flush();
  assert.deepEqual(ui.display(), detail(1, [102]));
  assert.deepEqual(ui.tabs(), [102]);
  assert.deepEqual(ui.commits, [1, 1]);
});

test("pending React updaters cannot apply after a switch or a newer read", async () => {
  const ui = harness();
  const first = ui.read();
  ui.requests[0].resolve(detail(1, [101]));
  await first; // accepted, but state updates are deliberately delayed
  ui.switchTo(2);
  ui.open(201);
  const current = ui.read();
  ui.requests[1].resolve(detail(2, [201]));
  await current;
  ui.flush();
  assert.deepEqual(ui.tabs(), [201]);
  assert.deepEqual(ui.commits, [2]);

  const older = ui.read();
  const later = ui.read();
  ui.requests[2].resolve(detail(2, []));
  await older;
  ui.requests[3].resolve(detail(2, [201]));
  await later;
  ui.flush();
  assert.deepEqual(ui.tabs(), [201]);
  assert.deepEqual(ui.commits, [2, 2]);
});

test("out-of-order completion and wrong-room response cannot regress an accepted snapshot", async () => {
  const ui = harness();
  const older = ui.read();
  const latest = ui.read();
  ui.requests[1].resolve(detail(1, [101]));
  await latest;
  ui.flush();
  ui.open(101);
  ui.requests[0].reject(new Error("obsolete same-room failure"));
  await older;
  const wrongRoom = ui.read();
  ui.requests[2].resolve(detail(2, [201]));
  await wrongRoom;
  const foreignFile = ui.read();
  ui.requests[3].resolve({
    workspace: { id: 1 },
    files: [{ id: 201, workspace_id: 2 }],
  });
  await foreignFile;
  ui.flush();
  assert.deepEqual(ui.display(), detail(1, [101]));
  assert.deepEqual(ui.tabs(), [101]);
  assert.deepEqual(ui.commits, [1]);
});

test("a callback from an abandoned visit cannot start another request", async () => {
  const old = new WorkspaceReads(1);
  const current = new WorkspaceReads(1);
  await old.read(
    () => current,
    () => assert.fail("stale callback attempted a request"),
    () => assert.fail("stale callback published a read"),
    () => assert.fail("stale callback changed availability"),
  );
});

test("a definitive denial fences even a newer read started before that denial", async () => {
  const visit = new WorkspaceReads(7);
  const requests = [];
  const events = [];
  const read = () => visit.read(() => visit, () => {
    const r = deferred(); requests.push(r); return r.promise;
  }, (_detail, guard) => { assert.ok(guard()); events.push("admitted"); },
  (guard, kind, sameVisit) => { assert.ok(guard() && sameVisit()); events.push(kind); });
  const a = read(), b = read();
  requests[0].reject(new WorkspaceReadError(403)); await a;
  requests[1].resolve(detail(7, [701])); await b;
  assert.deepEqual(events, ["denied"]);
  const fresh = read();
  requests[2].resolve(detail(7, [701])); await fresh;
  assert.deepEqual(events, ["denied", "admitted"]);
});

test("workspace file-list errors classify by typed status, not backend text", async () => {
  const visit = new WorkspaceReads(7);
  for (const [error, expected] of [
    ...[null, 408, 425, 429, 500, 503].map(n => [new WorkspaceReadError(n), "retryable"]),
    ...[401, 403, 404].map(n => [new WorkspaceReadError(n), "denied"]),
    [new WorkspaceReadError(400), "unavailable"], [new SyntaxError("503"), "unavailable"],
  ]) {
    await visit.read(() => visit, async () => { throw error; }, assert.fail,
      (guard, kind) => { assert.ok(guard()); assert.equal(kind, expected); });
  }
});

test("a deferred purge can clear the original visit only, even if retry settles before React flush", async () => {
  let visit = new WorkspaceReads(1); const original = visit;
  let currentProblem, purge;
  await original.read(() => visit, async () => { throw new WorkspaceReadError(401); }, assert.fail,
    (guard, _kind, sameVisit) => { currentProblem = guard; purge = sameVisit; });
  await original.read(() => visit, async () => { throw new WorkspaceReadError(503); }, assert.fail, () => {});
  assert.equal(currentProblem(), false); assert.equal(purge(), true);
  visit = new WorkspaceReads(1);
  assert.equal(purge(), false);
});
