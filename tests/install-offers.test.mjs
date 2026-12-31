import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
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
  assert.deepEqual(store.getSnapshot(), { offer: null, installed: true, promptPhase: "idle" });
  assert.equal(store.claim(next.event), false);
  store.retire(next.event);
  assert.deepEqual(store.getSnapshot(), { offer: null, installed: true, promptPhase: "idle" });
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

function deferredOffer() {
  let prompts = 0, finish;
  const event = new Event("beforeinstallprompt", { cancelable: true });
  event.prompt = async () => { prompts++; };
  event.userChoice = new Promise(resolve => { finish = outcome => resolve({outcome}); });
  return {event, finish, calls: () => prompts};
}

test("banner and Settings share one explicit prompt and one native attempt", async () => {
  const {target, entry} = fixture(), store = createInstallOffers(target,entry), native = deferredOffer();
  target.dispatchEvent(native.event);
  const seen = [], stop = store.subscribe(() => seen.push(store.getSnapshot().promptPhase));
  // Rendering the second surface, or dismissing the first notice, consumes nothing.
  assert.equal(native.calls(),0); assert.equal(store.getSnapshot().offer,native.event);
  const first = store.promptOnce(native.event);
  assert.equal(native.calls(),1); assert.equal(store.getSnapshot().promptPhase,"pending");
  await store.promptOnce(native.event);
  assert.equal(native.calls(),1);
  native.finish("accepted"); await first;
  assert.deepEqual(store.getSnapshot(),{offer:null,installed:false,promptPhase:"accepted"});
  await store.promptOnce(native.event); target.dispatchEvent(native.event);
  assert.equal(native.calls(),1); assert.equal(store.getSnapshot().offer,null);
  target.dispatchEvent(new Event("appinstalled"));
  assert.deepEqual(store.getSnapshot(),{offer:null,installed:true,promptPhase:"idle"});
  assert.deepEqual(seen,["pending","accepted","idle"]); stop();
});

test("a late failed offer cannot retire or hide a newer offer or an installed event", async () => {
  const {target,entry} = fixture(), store = createInstallOffers(target,entry);
  let reject;
  const old = offer(), next = deferredOffer();
  old.event.prompt = () => new Promise((_,r) => {reject=r;});
  target.dispatchEvent(old.event); const request=store.promptOnce(old.event);
  target.dispatchEvent(next.event);
  assert.equal(store.getSnapshot().offer,next.event); assert.equal(store.getSnapshot().promptPhase,"pending");
  await store.promptOnce(next.event); assert.equal(next.calls(),0);
  reject(Error("synthetic browser failure")); await request;
  assert.deepEqual(store.getSnapshot(),{offer:next.event,installed:false,promptPhase:"idle"});
  const second=store.promptOnce(next.event); assert.equal(next.calls(),1);
  target.dispatchEvent(new Event("appinstalled"));
  next.finish("dismissed"); await second;
  assert.deepEqual(store.getSnapshot(),{offer:null,installed:true,promptPhase:"idle"});
});

test("a failed prompt is consumed, while a fresh browser offer can be used later", async () => {
  const {target,entry}=fixture(), store=createInstallOffers(target,entry);
  const failed=offer(); failed.event.prompt=async()=>{throw Error("synthetic failure");};
  target.dispatchEvent(failed.event); await store.promptOnce(failed.event);
  assert.deepEqual(store.getSnapshot(),{offer:null,installed:false,promptPhase:"unavailable"});
  target.dispatchEvent(failed.event); assert.equal(store.getSnapshot().offer,null);
  const fresh=offer(); target.dispatchEvent(fresh.event); await store.promptOnce(fresh.event);
  assert.equal(fresh.calls(),1);
  assert.deepEqual(store.getSnapshot(),{offer:null,installed:false,promptPhase:"dismissed"});
});

test("the new explicit prompt path still cannot claim invitation or blocked entries", async () => {
  for (const kind of ["invitation","blocked"]) {
    const {target,entry}=fixture(kind), store=createInstallOffers(target,entry), native=offer();
    target.dispatchEvent(native.event); await store.promptOnce(native.event);
    assert.equal(native.calls(),0); assert.equal(native.event.defaultPrevented,false);
    assert.equal(store.getSnapshot().offer,null);
  }
});

test("Settings and the global notice mount under the same page-owned offer", async () => {
  const source = path => readFile(new URL(`../src/${path}`,import.meta.url),"utf8");
  const [settings,mount,banner,device]=await Promise.all([source("Settings.tsx"),source("mount.tsx"),source("UpdateBanner.tsx"),source("InstallOnDevice.tsx")]);
  assert.match(settings,/function AppearancePanel\(\)[\s\S]*?<Card>\s*<InstallOnDevice \/>\s*<\/Card>/);
  assert.match(mount,/<InstallOffersContext.Provider value=\{installOffers\}>[\s\S]*?<AuthGate invitation=\{invitation\}>[\s\S]*?<UpdateBanner installOffers=\{installOffers\}/);
  assert.match(banner,/onClick=\{\(\) => void installOffers.promptOnce\(offer\)\}/);
  assert.match(device,/useContext\(InstallOffersContext\)/);
  assert.match(device,/onClick=\{\(\) => \{ requestedHere.current = true; void store.promptOnce\(offer\); \}\}/);
  assert.doesNotMatch(device,/\bfetch\(|localStorage|sessionStorage|navigator\.serviceWorker/);
});

test("hosted install recovery runs the actual Settings fixture with pinned existing browser tooling", async () => {
  const source = path => readFile(new URL(`../${path}`,import.meta.url),"utf8");
  const [workflow,fixture]=await Promise.all([source(".github/workflows/test.yml"),source("scripts/device-install-browser.mjs")]);
  assert.match(workflow,/- name: Mounted device installation recovery regression\n\s+env:\n\s+NODE_PATH: \$\{\{ runner.temp \}\}\/nodarc-mounted-chat\/node_modules\n\s+PLAYWRIGHT_BROWSERS_PATH: \$\{\{ runner.temp \}\}\/nodarc-mounted-chat-browsers\n\s+run: node scripts\/device-install-browser\.mjs(?:\n|$)/);
  assert.match(fixture,/import Settings from "\.\/src\/Settings"/);
  assert.match(fixture,/<Settings me=\{/);
  assert.match(fixture,/for\(const width of \[320,390,1280\]\)/);
});
