import assert from "node:assert/strict";
import test from "node:test";
import {
  DirectDmController, DirectDmActionBusy, DIRECT_IP_CONSENT, directDmRequests, watchIncomingDirectDmOffer, DIRECT_INVITE_CHECK_MS,
} from "../src/directDmSignaling.ts";
import { describeDirectFile } from "../src/directDmTransfer.ts";

const id = "a".repeat(64), other = "b".repeat(64);
const file = new File([new Uint8Array([1, 2, 3])], "work-note.bin");
const manifest = await describeDirectFile(file);
const offeredUntil = Math.floor(Date.now() / 1000) + 60;
const acceptedUntil = offeredUntil + 240;
const SDP = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
const HOST = "candidate:1 1 udp 123 local-fixture.local 12345 typ host";
const candidate = (value = HOST) => ({ candidate: value, sdpMid: "0", sdpMLineIndex: 0, usernameFragment: "fixture" });
const signal = (seq, kind, payload) => ({ seq, kind, payload });
const box = (role, state, events = [], cursor = 0, extra = {}) => ({
  transfer: { id, ...manifest, role, state, expires_at: state === "offered" ? offeredUntil : acceptedUntil,
    events, next_cursor: cursor + events.length, ...extra },
});
const empty = { transfer: null }, ok = { ok: true };
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
class Peer extends EventTarget {
  closed = false;
  connectionState = "new";
  local = [];
  remote = [];
  candidates = [];
  createOffer() { return Promise.resolve({ type: "offer", sdp: SDP }); }
  createAnswer() { return Promise.resolve({ type: "answer", sdp: SDP }); }
  async setLocalDescription(description) {
    this.local.push(description);
    // ICE gathering before HTTP description ACK is common in real browsers.
    this.ice(candidate());
    this.ice(candidate(HOST.replace("typ host", "typ relay")));
  }
  async setRemoteDescription(description) { this.remote.push(description); }
  async addIceCandidate(value) { this.candidates.push(value); }
  ice(value) {
    const e = new Event("icecandidate");
    e.candidate = { ...value, toJSON: () => value };
    this.dispatchEvent(e);
  }
  data(channel) { const e = new Event("datachannel"); e.channel = channel; this.dispatchEvent(e); }
  close() { this.closed = true; this.connectionState = "closed"; this.dispatchEvent(new Event("connectionstatechange")); }
}
function harness(t, handler) {
  const local = new AbortController();
  let live = true;
  const scope = { viewerId: 1, peerId: 2, orgId: 7, signal: local.signal, isCurrent: () => live };
  const h = { calls: [], peers: [], sends: [], receives: [], views: [], local, hide: () => { live = false; } };
  const transport = {
    describeDirectFile,
    openDirectFilePeer(grant, authority) {
      assert.equal(grant.state, "accepted");
      assert.equal(authority.isCurrent(), true);
      assert.ok(authority.timeoutMs <= 120000);
      const peer = new Peer();
      h.peers.push({ peer, grant, authority });
      return { peer, close: () => peer.close() };
    },
    createDirectFileChannel(peer, grant, auth) {
      assert.equal(grant.role, "sender");
      assert.ok(auth.isCurrent());
      return { close() {} };
    },
    sendDirectFile(channel, grant, selected, auth) {
      const task = deferred();
      h.sends.push({ channel, grant, selected, auth, task });
      auth.signal.addEventListener("abort", () => task.reject(new Error("closed")), { once: true });
      return task.promise;
    },
    receiveDirectFile(channel, grant, auth) {
      const task = deferred();
      h.receives.push({ channel, grant, auth, task });
      auth.signal.addEventListener("abort", () => task.reject(new Error("closed")), { once: true });
      return task.promise;
    },
  };
  const controller = new DirectDmController(scope, async (action, signal) => {
    assert.ok(!signal.aborted);
    h.calls.push(action ?? { action: "GET" });
    return handler(action, h, signal);
  }, transport, (view) => h.views.push(view));
  h.controller = controller;
  t.after(() => controller.dispose());
  return h;
}
const acts = (h, name) => h.calls.filter((x) => x.action === name);

test("authenticated adapter binds displayed viewer and peer/org on reads and actions; no signal or manifest in URL", async () => {
  const seen = [], signal = new AbortController().signal;
  const request = directDmRequests({ viewerId: 1, peerId: 2, orgId: 7, signal, isCurrent: () => true }, async (...args) => { seen.push(args); return ok; });
  await request(undefined, signal);
  const body = { action: "signal", id, kind: "offer", payload: SDP };
  await request(body, signal);
  assert.deepEqual(seen, [
    ["/api/dm-transfer?with=2&org=7", { method: "GET", headers: { "X-Cortex-Transfer-Viewer": "1" }, signal }],
    ["/api/dm-transfer?with=2&org=7", { method: "POST", headers: { "X-Cortex-Transfer-Viewer": "1", "X-Cortex-Transfer-Action": "1" }, body, signal }],
  ]);
  assert.throws(() => directDmRequests({ viewerId: 2, peerId: 2, orgId: 7 }, () => {}));
});

test("only local File + invite ACK + accepted poll instantiates sender; description and candidates ordered, cursor advances after apply", async (t) => {
  let accepted = false, answered = false;
  const offerAck = deferred();
  const h = harness(t, async (action) => {
    if (!action) return empty;
    if (action.action === "invite") return box("sender", "offered");
    if (action.action === "poll") {
      if (!accepted) return box("sender", "offered");
      return box("sender", "accepted", answered && action.cursor === 0 ?
        [signal(1, "answer", SDP), signal(2, "candidate", JSON.stringify(candidate()))] : [], action.cursor);
    }
    if (action.action === "signal" && action.kind === "offer") return offerAck.promise;
    return ok;
  });
  const c = h.controller;
  await c.start();
  await assert.rejects(c.invite(file, "no"));
  await c.invite(file, DIRECT_IP_CONSENT);
  await c.refresh();
  assert.equal(c.current.state, "waiting");
  assert.equal(h.peers.length, 0);
  assert.deepEqual(acts(h, "invite")[0], { action: "invite", consent: DIRECT_IP_CONSENT, ...manifest });
  accepted = true;
  const pending = c.refresh();
  await turn();
  assert.equal(h.peers.length, 1);
  assert.equal(h.sends[0].selected, file);
  assert.equal(h.sends.length, 1);
  assert.deepEqual(acts(h, "signal").map((x) => x.kind), ["offer"]);
  // Concurrent refresh must not send a second offer or acknowledge unseen data.
  await c.refresh();
  offerAck.resolve(ok);
  await pending;
  assert.deepEqual(acts(h, "signal").map((x) => x.kind), ["offer", "candidate"]);
  assert.equal(JSON.parse(acts(h, "signal")[1].payload).candidate, HOST);
  answered = true;
  await c.refresh();
  await c.refresh();
  assert.deepEqual(acts(h, "poll").map((x) => x.cursor), [0, 0, 0, 2]);
  assert.deepEqual(h.peers[0].peer.remote, [{ type: "answer", sdp: SDP }]);
  assert.deepEqual(h.peers[0].peer.candidates, [candidate()]);
  h.sends[0].task.resolve();
  await turn();
  assert.equal(c.current.state, "sent");
  assert.match(c.current.message, /Disk save is not confirmed/);
  assert.equal(h.peers[0].peer.closed, true);
  assert.equal(c.takeReceipt(), undefined);
  assert.equal(acts(h, "leave").length, 0);
});

test("receiver explicitly accepts current ID; waits for answer ACK before receiving; receipt is an inert one-shot save", async (t) => {
  const answerAck = deferred();
  let accepted = false;
  const channel = { closed: false, close() { this.closed = true; } };
  const h = harness(t, async (action, h) => {
    if (!action) return box("receiver", "offered");
    if (action.action === "accept") { accepted = true; return box("receiver", "accepted"); }
    if (action.action === "poll") {
      assert.ok(accepted);
      return box("receiver", "accepted", action.cursor === 0 ?
        [signal(1, "offer", SDP), signal(2, "candidate", JSON.stringify(candidate()))] : [], action.cursor);
    }
    if (action.action === "signal" && action.kind === "answer") {
      h.peers[0].peer.data(channel);
      assert.equal(h.receives.length, 0);
      return answerAck.promise;
    }
    return ok;
  });
  const c = h.controller;
  await c.start();
  assert.equal(c.current.state, "incoming");
  assert.equal(h.peers.length, 0);
  await assert.rejects(c.accept(other, DIRECT_IP_CONSENT));
  await assert.rejects(c.accept(id, "no"));
  const work = c.accept(id, DIRECT_IP_CONSENT);
  await turn();
  assert.equal(h.peers.length, 1);
  assert.deepEqual(acts(h, "accept"), [{ action: "accept", id, consent: DIRECT_IP_CONSENT }]);
  assert.equal(h.sends.length, 0);
  assert.deepEqual(acts(h, "signal").map((x) => x.kind), ["answer"]);
  answerAck.resolve(ok);
  await work;
  assert.equal(h.receives.length, 1);
  assert.equal(h.receives[0].channel, channel);
  assert.deepEqual(acts(h, "signal").map((x) => x.kind), ["answer", "candidate"]);
  await c.refresh();
  assert.deepEqual(acts(h, "poll").map((x) => x.cursor), [0, 2]);
  const receipt = { ...manifest, blob: new Blob([await file.arrayBuffer()], { type: "application/octet-stream" }) };
  h.receives[0].task.resolve(receipt);
  await turn();
  assert.equal(h.peers[0].peer.closed, true);
  assert.equal(c.current.state, "received");
  assert.equal("blob" in c.current, false);
  // The old button may still receive a click after the promise resolves.
  await c.cancel(id, "leave");
  assert.equal(c.current.state, "received");
  assert.equal(c.takeReceipt(), receipt);
  assert.equal(c.takeReceipt(), undefined);
  assert.equal(c.current.state, "closed");
  assert.equal(acts(h, "leave").length, 0);
});

test("accepted GET in another same-cookie tab or stale prior invite cannot open or resume a peer", async (t) => {
  for (const [role, state] of [["sender", "offered"], ["sender", "accepted"], ["receiver", "accepted"]]) {
    const h = harness(t, () => box(role, state));
    await h.controller.start();
    await h.controller.refresh();
    assert.equal(h.controller.current.state, "busy-elsewhere");
    await assert.rejects(h.controller.invite(file, DIRECT_IP_CONSENT));
    await assert.rejects(h.controller.accept(id, DIRECT_IP_CONSENT));
    assert.equal(h.peers.length, 0);
    assert.deepEqual(h.calls.map((x) => x.action), ["GET", "GET"]);
    await assert.rejects(h.controller.cancel(id,"leave"));
    assert.equal(h.controller.current.state, "busy-elsewhere");
    assert.equal(h.calls.length, 2);
  }
});

test("invalid mailbox order, mismatched ICE, duplicate description, changed ID or media fail closed without retries", async (t) => {
  for (const [events, extra] of [
    [[signal(2, "answer", SDP)], {}],
    [[signal(1, "candidate", JSON.stringify(candidate()))], {}],
    [[signal(1, "answer", SDP), signal(2, "answer", SDP)], {}],
    [[signal(1, "answer", "v=0\r\nm=audio 9 RTP/AVP 0\r\n")], {}],
    [[signal(1, "answer", SDP), signal(2, "candidate", JSON.stringify(candidate(HOST.replace("typ host", "typ srflx"))))], {}],
    [[], { id: other }],
  ]) {
    const h = harness(t, (action) => !action ? empty : action.action === "invite" ? box("sender", "offered") :
      action.action === "poll" ? box("sender", "accepted", events, 0, extra) : ok);
    const c = h.controller;
    await c.start();
    await c.invite(file, DIRECT_IP_CONSENT);
    await c.refresh();
    assert.equal(c.current.state, "failed");
    assert.ok(h.peers.every(({ peer, authority }) => peer.closed && authority.signal.aborted));
    const count = h.calls.length;
    await c.refresh();
    assert.equal(h.calls.length, count);
    assert.equal(c.takeReceipt(), undefined);
    assert.equal(acts(h, "leave").length, 0);
  }
});

test("revocation or lost heartbeat stops peer, ignores delayed results and does not replay", async (t) => {
  let denied = false;
  const h = harness(t, (action) => {
    if (!action) return empty;
    if (action.action === "invite") return box("sender", "offered");
    if (action.action === "poll") { if (denied) throw new Error("raw sensitive server diagnostic"); return box("sender", "accepted"); }
    return ok;
  });
  await h.controller.start();
  await h.controller.invite(file, DIRECT_IP_CONSENT);
  await h.controller.refresh();
  denied = true;
  await h.controller.refresh();
  assert.equal(h.controller.current.state, "failed");
  assert.doesNotMatch(h.controller.current.message, /sensitive/);
  assert.equal(h.peers[0].peer.closed, true);
  assert.equal(h.peers[0].authority.isCurrent(), false);
  const count = h.calls.length;
  await h.controller.refresh();
  assert.equal(h.calls.length, count);
});

test("pending accepted poll aborted by scope switch cannot create connection even after late completion", async (t) => {
  const pending = deferred();
  const h = harness(t, (action) => {
    if (!action) return box("receiver", "offered");
    if (action.action === "accept") return box("receiver", "accepted");
    if (action.action === "poll") return pending.promise;
    return ok;
  });
  await h.controller.start();
  const work = h.controller.accept(id, DIRECT_IP_CONSENT);
  await turn();
  h.local.abort();
  pending.resolve(box("receiver", "accepted", [signal(1, "offer", SDP)]));
  await work;
  assert.equal(h.controller.current.state, "closed");
  assert.equal(h.peers.length, 0);
  assert.equal(acts(h, "signal").length, 0);
});

test("decline is bound to the exact invitation displayed, never its replacement or an active transfer", async (t) => {
  let offerId = id;
  const h = harness(t, (action) => !action ? box("receiver", "offered", [], 0, { id: offerId }) :
    action.action === "accept" || action.action === "poll" ? box("receiver", "accepted", [], 0, { id: offerId }) : ok);
  const c = h.controller;
  await c.start();
  const reviewed = c.current.transfer.id;
  offerId = other;
  await c.refresh();
  await assert.rejects(c.cancel(reviewed, "decline"));
  await assert.rejects(c.cancel(other, "leave"));
  assert.equal(c.current.state, "incoming");
  assert.equal(c.current.transfer.id, other);
  assert.deepEqual(acts(h, "decline"), []);
  assert.deepEqual(acts(h, "leave"), []);
  await c.accept(other, DIRECT_IP_CONSENT);
  await assert.rejects(c.cancel(other, "decline"));
  await assert.rejects(c.cancel(reviewed, "leave"));
  assert.equal(c.current.state, "negotiating");
  assert.equal(h.peers[0].peer.closed, false);
  assert.deepEqual(acts(h, "decline"), []);
  assert.deepEqual(acts(h, "leave"), []);
  await c.cancel(other, "leave");
  assert.deepEqual(acts(h, "leave"), [{ action: "leave", id: other }]);
});

test("explicit decline and active cancellation are distinct; active close precedes leave", async (t) => {
  const receiver = harness(t, (action) => action ? empty : box("receiver", "offered"));
  await receiver.controller.start();
  await receiver.controller.cancel(id,"decline");
  assert.deepEqual(acts(receiver, "decline"), [{ action: "decline", id }]);
  assert.equal(receiver.peers.length, 0);
  const sender = harness(t, (action, h) => {
    if (!action) return empty;
    if (action.action === "invite") return box("sender", "offered");
    if (action.action === "poll") return box("sender", "accepted");
    if (action.action === "leave") { assert.equal(h.peers[0].peer.closed, true); return empty; }
    return ok;
  });
  await sender.controller.start();
  await sender.controller.invite(file, DIRECT_IP_CONSENT);
  await sender.controller.refresh();
  await sender.controller.cancel(id,"leave");
  assert.equal(sender.controller.current.state, "cancelled");
  assert.deepEqual(acts(sender, "leave"), [{ action: "leave", id }]);
  assert.equal(sender.peers[0].authority.isCurrent(), false);
});

test("hidden/inactive pane discards active peer immediately on disposal; a verified receipt cannot escape a changed scope", async (t) => {
  const h = harness(t, (action) => !action ? box("receiver", "offered") : action.action === "accept" ?
    box("receiver", "accepted") : action.action === "poll" ?
      box("receiver", "accepted", action.cursor === 0 ? [signal(1, "offer", SDP)] : [], action.cursor) : ok);
  const c = h.controller;
  await c.start();
  await c.accept(id, DIRECT_IP_CONSENT);
  h.peers[0].peer.data({ close() {} });
  assert.equal(h.receives.length, 1);
  h.receives[0].task.resolve({ ...manifest, blob: new Blob([await file.arrayBuffer()], { type: "application/octet-stream" }) });
  await turn();
  assert.equal(c.current.state, "received");
  h.hide();
  assert.equal(c.takeReceipt(), undefined);
  assert.equal(c.current.state, "closed");
  assert.equal(h.peers[0].peer.closed, true);
});

test("stalled heartbeat invokes local lease fence and closes even if request ignores abort", { timeout: 8500 }, async (t) => {
  let polls = 0;
  const stalled = deferred();
  const h = harness(t, (action) => {
    if (!action) return empty;
    if (action.action === "invite") return box("sender", "offered");
    if (action.action === "poll") { polls++; return polls === 1 ? box("sender", "accepted") : stalled.promise; }
    return ok;
  });
  await h.controller.start();
  await h.controller.invite(file, DIRECT_IP_CONSENT);
  await h.controller.refresh();
  const pending = h.controller.refresh();
  await pending;
  assert.equal(h.peers[0].peer.closed, true);
  assert.equal(h.controller.current.state, "failed");
  assert.equal(h.peers[0].authority.isCurrent(), false);
  stalled.resolve(box("sender", "accepted", [signal(1, "answer", SDP)]));
  await turn();
  assert.deepEqual(h.peers[0].peer.remote, []);
  assert.equal(polls, 2);
});

test("active controller invalidates lease on inactive pane/logout; unexpected second channel is closed", async (t) => {
  const fixture = (action) => !action ? box("receiver", "offered") : action.action === "accept" ?
    box("receiver", "accepted") : action.action === "poll" ?
      box("receiver", "accepted", action.cursor === 0 ? [signal(1, "offer", SDP)] : [], action.cursor) : ok;
  const hidden = harness(t, fixture);
  await hidden.controller.start();
  await hidden.controller.accept(id, DIRECT_IP_CONSENT);
  hidden.hide();
  await new Promise((resolve) => setTimeout(resolve, 280));
  assert.equal(hidden.controller.current.state, "closed");
  assert.ok(hidden.peers[0].peer.closed);
  assert.equal(hidden.peers[0].authority.isCurrent(), false);

  const loggedOut = harness(t, fixture);
  await loggedOut.controller.start();
  await loggedOut.controller.accept(id, DIRECT_IP_CONSENT);
  loggedOut.local.abort();
  assert.equal(loggedOut.controller.current.state, "closed");
  assert.ok(loggedOut.peers[0].peer.closed);

  const extra = harness(t, fixture);
  await extra.controller.start();
  await extra.controller.accept(id, DIRECT_IP_CONSENT);
  extra.peers[0].peer.data({ close() {} });
  const second = { closed: false, close() { this.closed = true; } };
  extra.peers[0].peer.data(second);
  assert.equal(second.closed, true);
  assert.equal(extra.receives.length, 1);
  assert.ok(extra.peers[0].peer.closed);
  assert.equal(extra.controller.current.state, "failed");
});

test("incoming marker polls only the current scope, accepts only a valid offered recipient and expires locally", async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis:["setTimeout","Date"], now:start });
  const local = new AbortController();
  const values = [];
  let result = box("receiver","offered",[],0,{expires_at: Math.floor(start/1000)+2});
  const requests = [];
  const scope = {viewerId:1,peerId:2,orgId:7,signal:local.signal,isCurrent:()=>true};
  const stop = watchIncomingDirectDmOffer(scope, async signal => {requests.push(signal); return result;}, v => values.push(v));
  t.after(stop);
  const settle = async () => {for(let i=0;i<16;i++)await Promise.resolve();};
  await settle();
  assert.deepEqual(values,[true]); assert.equal(requests.length,1);
  t.mock.timers.tick(2500); await settle();
  assert.equal(values.at(-1),false); assert.equal(requests.length,1);
  t.mock.timers.tick(DIRECT_INVITE_CHECK_MS-2500); await settle();
  assert.equal(requests.length,2); assert.equal(values.at(-1),false);
  for (const status of [
    box("receiver","accepted",[],0,{expires_at:Math.floor(start/1000)+100}),
    box("sender","offered",[],0,{expires_at:Math.floor(start/1000)+100}),
    box("receiver","offered",[],0,{expires_at:Math.floor(start/1000)+100,sha256:"invalid"}),
    empty,
  ]) {
    result=status;
    t.mock.timers.tick(DIRECT_INVITE_CHECK_MS); await settle();
    assert.equal(values.at(-1),false);
  }
  result=box("receiver","offered",[],0,{expires_at:Math.floor(start/1000)+100});
  t.mock.timers.tick(DIRECT_INVITE_CHECK_MS); await settle();
  assert.equal(values.at(-1),true);
  const count=requests.length;
  local.abort();
  assert.equal(values.at(-1),false);
  t.mock.timers.tick(DIRECT_INVITE_CHECK_MS*3); await settle();
  assert.equal(requests.length,count);
  assert.ok(values.every(v=>typeof v==="boolean"));
});

test("marker clears on request stall or denial; delayed result cannot revive it or start a second poll while pending", async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis:["setTimeout","Date"], now:start });
  const local=new AbortController(), stalled=deferred(), late=deferred();
  const signals=[], values=[];
  const granted=box("receiver","offered",[],0,{expires_at:Math.floor(start/1000)+100});
  const stop=watchIncomingDirectDmOffer({viewerId:1,peerId:2,orgId:7,signal:local.signal,isCurrent:()=>true},
    async signal => {
      signals.push(signal);
      if(signals.length===1)return granted;
      if(signals.length===2)return stalled.promise;
      if(signals.length===3)throw Error("sensitive status error");
      return late.promise;
    },v=>values.push(v));
  t.after(stop);
  const settle=async()=>{for(let i=0;i<16;i++)await Promise.resolve();};
  await settle(); assert.equal(values.at(-1),true);
  t.mock.timers.tick(DIRECT_INVITE_CHECK_MS);await settle();
  assert.equal(signals.length,2);
  t.mock.timers.tick(2999);await settle();
  assert.equal(signals.length,2);assert.equal(values.at(-1),true);
  t.mock.timers.tick(1);await settle();
  assert.equal(signals[1].aborted,true);assert.equal(values.at(-1),false);
  t.mock.timers.tick(DIRECT_INVITE_CHECK_MS*3);await settle();
  assert.equal(signals.length,2); // the aborted request ignored its signal
  stalled.resolve(granted);await settle();
  assert.equal(values.at(-1),false);
  t.mock.timers.tick(DIRECT_INVITE_CHECK_MS);await settle();
  assert.equal(signals.length,3);assert.equal(values.at(-1),false);
  t.mock.timers.tick(DIRECT_INVITE_CHECK_MS);await settle();
  assert.equal(signals.length,4);
  local.abort();assert.equal(signals[3].aborted,true);
  late.resolve(granted);await settle();
  t.mock.timers.tick(DIRECT_INVITE_CHECK_MS*3);await settle();
  assert.equal(values.at(-1),false);assert.equal(signals.length,4);
});

test("a held idle poll rejects a send before file inspection or a write; only a fresh click can invite", async (t) => {
  const pending = deferred();
  let reads = 0, inspected = 0;
  class TrackedFile extends File {
    async arrayBuffer() { inspected++; return super.arrayBuffer(); }
  }
  const chosen = new TrackedFile([new Uint8Array([1, 2, 3])], file.name);
  const h = harness(t, (a) => !a ? (++reads === 1 ? empty : pending.promise) : box("sender", "offered"));
  await h.controller.start();
  const poll = h.controller.refresh();
  await assert.rejects(h.controller.invite(chosen, DIRECT_IP_CONSENT), DirectDmActionBusy);
  assert.equal(inspected, 0);
  pending.resolve(empty); await poll;
  assert.equal(acts(h, "invite").length, 0);
  assert.equal(h.controller.current.state, "idle");
  await h.controller.invite(chosen, DIRECT_IP_CONSENT);
  assert.equal(acts(h, "invite").length, 1);
  assert.equal(h.controller.current.state, "waiting");
});

test("a blocked accept never follows a replacement offer and does not open a peer", async (t) => {
  const pending = deferred();
  let reads = 0;
  const h = harness(t, () => ++reads === 1 ? box("receiver", "offered") : pending.promise);
  await h.controller.start();
  const poll = h.controller.refresh();
  await assert.rejects(h.controller.accept(id, DIRECT_IP_CONSENT), DirectDmActionBusy);
  pending.resolve(box("receiver", "offered", [], 0, { id: other })); await poll;
  await assert.rejects(h.controller.accept(id, DIRECT_IP_CONSENT), /current invitation/);
  assert.equal(h.controller.current.transfer.id, other);
  assert.equal(acts(h, "accept").length, 0);
  assert.equal(h.peers.length, 0);
});
