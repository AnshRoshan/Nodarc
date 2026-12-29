import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createInvitationEntry } from "../src/invitationRecipient.ts";

const token = "a".repeat(64);
const target = () => ({ username: "recipient", org_name: "Fixture Team", expires_at: Math.floor(Date.now() / 1000) + 60 });
const fixture = (t, responder, extra = {}, scrub = true) => {
  const calls = [];
  const location = { pathname: "/", search: "", hash: "#invite=" + token, protocol: "https:", hostname: "fixture.invalid", ...extra };
  const page = { location, history: { replaceState(_state, _title, path) {
    assert.equal(path, "/");
    if (!scrub) throw new Error("Synthetic scrub denial");
    Object.assign(location, { pathname: "/", search: "", hash: "" });
  } } };
  const entry = createInvitationEntry(page, (action, signal) => {
    assert.equal(location.hash, "");
    assert.equal(location.pathname, "/");
    assert.equal(location.search, "");
    assert.equal(signal.aborted, false);
    calls.push({ action, signal });
    return responder(action, signal);
  });
  t.after(() => entry.abandon());
  return { entry, location, calls };
};

test("normal workspace preserves unrelated URLs; invalid scrub cannot start the normal session or invite", async (t) => {
  const normal = fixture(t, () => assert.fail(), { hash: "#workspace", pathname: "/working" });
  assert.deepEqual(normal.entry.getSnapshot(), { kind: "workspace", signIn: false });
  assert.equal(normal.location.hash, "#workspace");
  const blocked = fixture(t, () => assert.fail(), {}, false);
  assert.deepEqual(blocked.entry.getSnapshot(), { kind: "blocked" });
  blocked.entry.continueToWorkspace(true);
  assert.deepEqual(blocked.entry.getSnapshot(), { kind: "blocked" });
  assert.equal(await blocked.entry.preview(), false);
  assert.equal(blocked.calls.length, 0);
  const malformed = fixture(t, () => assert.fail(), { search: "?other=1" });
  assert.equal(malformed.location.hash, "");
  assert.equal(malformed.entry.getSnapshot().kind, "invitation");
  assert.equal(malformed.entry.getSnapshot().view.state, "unavailable");
  assert.equal(await malformed.entry.preview(), false);
  malformed.entry.continueToWorkspace(false);
  assert.deepEqual(malformed.entry.getSnapshot(), { kind: "workspace", signIn: false });
});

test("page capture is independent of StrictMode resubscription; creation requires explicit actions and then separate navigation", async (t) => {
  const f = fixture(t, action => action.action === "preview" ? target() : { ok: true, username: "recipient" });
  const { entry, location, calls } = f;
  assert.equal(location.hash, "");
  assert.equal(calls.length, 0);
  const first = entry.getSnapshot();
  const events = [];
  // Simulate StrictMode's mount -> cleanup -> subscription setup. Removing
  // observers is not permission to destroy the already captured controller.
  const off = entry.subscribe(() => events.push("old"));
  off();
  const off2 = entry.subscribe(() => events.push(entry.getSnapshot()));
  assert.equal(entry.getSnapshot(), first);
  assert.equal(await entry.preview(), true);
  const review = entry.getSnapshot().view.preview;
  assert.deepEqual(calls.map(c => c.action), [{ action: "preview", token }]);
  const password = "  fixture-password  ";
  const result = await entry.redeem(review, "  Fixture User  ", password);
  assert.equal(result.state, "created");
  assert.deepEqual(calls.map(c => c.action), [
    { action: "preview", token },
    { action: "redeem", token, name: "Fixture User", password },
  ]);
  assert.equal(entry.getSnapshot().kind, "invitation");
  assert.equal(entry.getSnapshot().view.state, "created");
  assert.doesNotMatch(JSON.stringify(events), new RegExp(token));
  assert.doesNotMatch(JSON.stringify(events), /fixture-password/);
  entry.continueToWorkspace(true);
  assert.deepEqual(entry.getSnapshot(), { kind: "workspace", signIn: true });
  assert.equal(await entry.preview(), false);
  assert.equal(calls.length, 2);
  off2();
});

test("stop waiting and page departure cannot replay redemption or falsely report cancellation", async (t) => {
  for (const end of ["stopWaiting", "abandon"]) {
    let finish;
    const f = fixture(t, action => action.action === "preview" ? target() : new Promise(resolve => { finish = resolve; }));
    await f.entry.preview();
    const review = f.entry.getSnapshot().view.preview;
    const pending = f.entry.redeem(review, "Fixture User", "fixture-password");
    assert.equal(f.entry.getSnapshot().view.state, "redeeming");
    f.entry[end]();
    assert.equal(f.calls[1].signal.aborted, true);
    assert.equal(f.entry.getSnapshot().view.state, "uncertain");
    finish({ ok: true, username: "recipient" });
    await pending;
    assert.equal(f.entry.getSnapshot().view.state, "uncertain");
    assert.equal((await f.entry.redeem(review, "Fixture User", "fixture-password")).state, "not-started");
    assert.equal(f.calls.length, 2);
    f.entry.continueToWorkspace(true);
    assert.deepEqual(f.entry.getSnapshot(), { kind: "workspace", signIn: true });
  }
});

test("restored or replaced invitation fragment never reopens the captured flow", async (t) => {
  const f = fixture(t, () => target());
  await f.entry.preview();
  f.location.hash = "#invite=" + "b".repeat(64);
  f.entry.addressChanged();
  assert.equal(f.location.hash, "");
  assert.equal(f.entry.getSnapshot().view.state, "unavailable");
  assert.equal(await f.entry.preview(), false);
  assert.equal(f.calls.length, 1);
});

test("bootstrap captures before dynamically importing the application and normal gate owns the session check", async () => {
  const index = await readFile(new URL("../src/index.tsx", import.meta.url), "utf8");
  assert.match(index, /const invitation = captureBrowserInvitationEntry\(\);\s*const installOffers = createInstallOffers\(window, invitation\);\s*void import\("\.\/mount"\)\.then\(\(\{ mount \}\) => mount\(invitation, installOffers\)\)/u);
  assert.deepEqual([...index.matchAll(/^import [^\n]+ from "([^"]+)";$/gmu)].map(match => match[1]),
    ["./invitationClient", "./installOffers"]);
  const gate = await readFile(new URL("../src/AuthGate.tsx", import.meta.url), "utf8");
  assert.match(gate, /if \(snapshot\.kind !== "workspace"\)\s*\{\s*return <InvitationAccount/u);
  assert.match(gate, /<SessionGate initialSignIn=\{snapshot\.signIn\} \/>/u);
});
