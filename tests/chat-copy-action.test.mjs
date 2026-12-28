import assert from "node:assert/strict";
import test from "node:test";
import { createChatCopyAction } from "../src/chatCopyAction.ts";

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("an explicit copy waits for actual browser confirmation, with only one in-flight write", async () => {
  const action = createChatCopyAction(), writes = [], states = [], gate = deferred();
  const clipboard = { writeText(text) { writes.push(text); return gate.promise; } };
  const first = action.copy("fixture", () => clipboard, phase => states.push(phase));
  assert.deepEqual(writes, ["fixture"]);
  assert.deepEqual(states, ["pending"]);
  await action.copy("second fixture", () => clipboard, phase => states.push(phase));
  assert.deepEqual(writes, ["fixture"]);
  gate.resolve();
  await first;
  assert.deepEqual(states, ["pending", "copied"]);
});

test("unavailable and denied clipboard APIs never report copied, fall back or retry silently", async () => {
  const action = createChatCopyAction();
  for (const getClipboard of [
    () => undefined,
    () => ({}),
    () => { throw new Error("denied getter"); },
    () => ({writeText() { throw new Error("denied write"); }}),
    () => ({writeText: async () => { throw new Error("rejected permission"); }}),
  ]) {
    const states = [];
    await action.copy("fixture", getClipboard, phase => states.push(phase));
    assert.deepEqual(states, ["pending", "failed"]);
  }
});

test("late acknowledgments after text change or unmount cannot report success/failure in the replacement", async () => {
  for (const rejected of [true, false]) {
    const action = createChatCopyAction(), oldStates = [], newStates = [];
    const old = deferred(), current = deferred();
    const a = action.copy("former fixture", () => ({writeText: () => old.promise}), phase => oldStates.push(phase));
    action.invalidate();
    const b = action.copy("new fixture", () => ({writeText: () => current.promise}), phase => newStates.push(phase));
    if (rejected) old.reject(new Error("old write")); else old.resolve();
    await a;
    assert.deepEqual(oldStates, ["pending"]);
    assert.deepEqual(newStates, ["pending"]);
    current.resolve();
    await b;
    assert.deepEqual(newStates, ["pending", "copied"]);
  }
});
