import assert from "node:assert/strict";
import test from "node:test";
import { createInstallOffers } from "../src/installOffers.ts";

function fixture(kind = "workspace") {
  const target = new EventTarget();
  const listeners = new Set();
  let state = { kind };
  const entry = {
    getSnapshot: () => state,
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { target, entry, listeners, enterWorkspace() {
    state = { kind: "workspace" };
    listeners.forEach(listener => listener());
  }};
}

function offer() {
  let prompts = 0;
  const event = new Event("beforeinstallprompt", { cancelable: true });
  event.prompt = async () => { prompts++; };
  event.userChoice = Promise.resolve({ outcome: "dismissed" });
  return { event, calls: () => prompts };
}

test("an install offer arriving while the app chunk loads survives observer cleanup", async () => {
  const { target, entry } = fixture();
  const store = createInstallOffers(target, entry);
  const early = offer();
  target.dispatchEvent(early.event); // no React observer yet
  assert.equal(early.event.defaultPrevented, true);
  const initial = store.getSnapshot();
  assert.equal(initial.offer, early.event);
  assert.equal(early.calls(), 0);
  const off = store.subscribe(() => assert.fail("retired observer"));
  off();
  const dispose = store.subscribe(() => {});
  assert.equal(store.getSnapshot(), initial); // StrictMode resubscription
  assert.equal(store.claim(early.event), true);
  await early.event.prompt();
  await early.event.userChoice;
  assert.equal(store.claim(early.event), false);
  store.retire(early.event);
  target.dispatchEvent(early.event);
  assert.equal(store.getSnapshot().offer, null);
  assert.equal(early.calls(), 1);
  dispose();
});

test("a newer offer cannot be retired by an earlier completion; install confirmation hides it", () => {
  const { target, entry } = fixture();
  const store = createInstallOffers(target, entry);
  const first = offer();
  const next = offer();
  target.dispatchEvent(first.event);
  assert.equal(store.claim(first.event), true);
  target.dispatchEvent(next.event);
  store.retire(first.event);
  assert.equal(store.getSnapshot().offer, next.event);
  assert.equal(store.claim(first.event), false);
  target.dispatchEvent(new Event("appinstalled"));
  assert.deepEqual(store.getSnapshot(), { offer: null, installed: true });
  assert.equal(store.claim(next.event), false);
  store.retire(next.event);
  assert.deepEqual(store.getSnapshot(), { offer: null, installed: true });
  assert.equal(first.calls() + next.calls(), 0);
});

test("invite-only and blocked pages leave native events alone; explicit workspace entry activates capture", () => {
  for (const kind of ["invitation", "blocked"]) {
    const f = fixture(kind);
    const store = createInstallOffers(f.target, f.entry);
    const before = offer();
    f.target.dispatchEvent(before.event);
    assert.equal(before.event.defaultPrevented, false);
    assert.equal(store.getSnapshot().offer, null);
    assert.equal(store.claim(before.event), false);
    if (kind === "blocked") continue;
    f.enterWorkspace();
    assert.equal(f.listeners.size, 0);
    const next = offer();
    f.target.dispatchEvent(next.event);
    assert.equal(next.event.defaultPrevented, true);
    assert.equal(store.getSnapshot().offer, next.event);
    assert.equal(next.calls(), 0);
  }
});
