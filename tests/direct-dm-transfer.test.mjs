import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  DIRECT_FILE_MAX_BYTES, DIRECT_FILE_CHUNK_BYTES, DIRECT_FILE_LABEL, DIRECT_FILE_PROTOCOL,
  describeDirectFile, sendDirectFile, receiveDirectFile, openDirectFilePeer, createDirectFileChannel,
} from "../src/directDmTransfer.ts";

const id = "a".repeat(64);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const ctl = (type, ident = id) => JSON.stringify({ v: 1, id: ident, type });
const wait = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const grant = (role, bytes, extra = {}) => ({ id, role, state: "accepted", name: "team-note.bin", size: bytes.length,
  sha256: digest(bytes), expires_at: Math.floor(Date.now() / 1000) + 60, ...extra });
const context = (extra = {}) => ({ signal: new AbortController().signal, isCurrent: () => true, timeoutMs: 4000, ...extra });
const frame = (offset, data) => {
  const out = new ArrayBuffer(4 + data.length);
  new DataView(out).setUint32(0, offset);
  new Uint8Array(out, 4).set(data);
  return out;
};
const code = (wanted) => (error) => { assert.equal(error.code, wanted); return true; };

// Ordered reliable in-memory channel with real asynchronous bufferedAmount
// behaviour, no sockets or ICE servers. Slow batched delivery forces the
// sender's high/low water path rather than draining each chunk synchronously.
class Channel extends EventTarget {
  label = DIRECT_FILE_LABEL;
  protocol = DIRECT_FILE_PROTOCOL;
  ordered = true;
  negotiated = false;
  maxPacketLifeTime = null;
  maxRetransmits = null;
  readyState = "open";
  binaryType = "blob";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  maxBuffered = 0;
  queue = [];
  sent = [];
  flushTimer;
  send(data) {
    assert.equal(this.readyState, "open");
    const size = typeof data === "string" ? new TextEncoder().encode(data).length : data.byteLength;
    const snapshot = typeof data === "string" ? data : data.slice(0);
    this.sent.push(snapshot);
    this.queue.push({ size, data: snapshot });
    this.bufferedAmount += size;
    this.maxBuffered = Math.max(this.maxBuffered, this.bufferedAmount);
    if (this.flushTimer === undefined) this.flushTimer = setTimeout(() => this.flush(), 5);
  }
  flush() {
    this.flushTimer = undefined;
    for (const { size, data } of this.queue.splice(0)) {
      const before = this.bufferedAmount;
      this.bufferedAmount -= size;
      if (this.peer?.readyState === "open") this.peer.inject(data);
      if (before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) {
        this.dispatchEvent(new Event("bufferedamountlow"));
      }
    }
  }
  inject(data) { this.dispatchEvent(new MessageEvent("message", { data })); }
  close() {
    if (this.readyState === "closed") return;
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.queue = [];
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
    this.peer?.close();
  }
}
function pair() { const a = new Channel(), b = new Channel(); a.peer = b; b.peer = a; return [a, b]; }
class TrackedFile extends File {
  reads = 0;
  arrayBuffer() { this.reads++; return super.arrayBuffer(); }
}

test("manifest bounds, safe basename, exact SHA-256 from the user's selected File", async () => {
  const data = new Uint8Array([1, 2, 3, 4]);
  assert.deepEqual(await describeDirectFile(new File([data], "résumé.pdf")), { name: "résumé.pdf", size: 4, sha256: digest(data) });
  for (const name of ["../secret", "bad\\name", ".", "..", " spaced", "bad\u0001", "bad\u0085", "bad\u202e", "é".repeat(128)]) {
    await assert.rejects(describeDirectFile(new File([data], name)), code("invalid_offer"));
  }
  for (const point of [0x00ad, 0x061c, 0x180e, 0x200b, 0x200f, 0x2028, 0x202e, 0x2060, 0x206f, 0xfeff, 0xfff9, 0xfffb]) {
    await assert.rejects(describeDirectFile(new File([data], `bad${String.fromCodePoint(point)}name`)), code("invalid_offer"));
  }
  await assert.rejects(describeDirectFile(new File([], "empty")), code("invalid_offer"));
  await assert.rejects(describeDirectFile(new File([new Uint8Array(DIRECT_FILE_MAX_BYTES + 1)], "large")), code("invalid_offer"));
});

test("receiver consent releases bytes; bounded ordered chunks, backpressure and verified ACK complete exactly once", async () => {
  const data = Uint8Array.from({ length: 800_000 }, (_, i) => i % 251);
  const file = new TrackedFile([data], "team-note.bin");
  const [sender, receiver] = pair();
  const sentProgress = [], receivedProgress = [];
  const sending = sendDirectFile(sender, grant("sender", data), file, context({ onProgress: (n) => sentProgress.push(n) }));
  await wait(15);
  assert.equal(file.reads, 0);
  assert.deepEqual(sender.sent, []);
  const receiving = receiveDirectFile(receiver, grant("receiver", data), context({ onProgress: (n) => receivedProgress.push(n) }));
  const [, receipt] = await Promise.all([sending, receiving]);
  assert.equal(file.reads, 1);
  assert.deepEqual(new Uint8Array(await receipt.blob.arrayBuffer()), data);
  assert.equal(receipt.blob.type, "application/octet-stream");
  assert.equal(receipt.name, "team-note.bin");
  assert.equal(receipt.sha256, digest(data));
  assert.equal(sentProgress.at(-1), data.length);
  assert.equal(receivedProgress.at(-1), data.length);
  assert.deepEqual(receiver.sent, [ctl("ready"), ctl("ack")]);
  assert.equal(sender.sent.at(-1), ctl("end"));
  const chunks = sender.sent.filter((value) => value instanceof ArrayBuffer);
  assert.equal(chunks.length, Math.ceil(data.length / DIRECT_FILE_CHUNK_BYTES));
  assert.ok(chunks.every((chunk, i) => chunk.byteLength <= 4 + DIRECT_FILE_CHUNK_BYTES && new DataView(chunk).getUint32(0) === i * DIRECT_FILE_CHUNK_BYTES));
  assert.ok(sender.maxBuffered > 64 * 1024 && sender.maxBuffered <= 256 * 1024 + 192);
  assert.equal(sender.readyState, "closed");
  assert.equal(receiver.readyState, "closed");
});

test("no channel/peer accepts offered, malformed, expired, role-mismatched, unauthorized or unreliable state", async () => {
  const bytes = new Uint8Array([1]);
  const file = new File([bytes], "team-note.bin");
  for (const [value, options, wanted] of [
    [grant("sender", bytes, { state: "offered" }), context(), "invalid_offer"],
    [grant("receiver", bytes), context(), "invalid_offer"],
    [grant("sender", bytes, { sha256: "A".repeat(64) }), context(), "invalid_offer"],
    [grant("sender", bytes, { expires_at: 1 }), context(), "expired"],
    [grant("sender", bytes), context({ isCurrent: () => false }), "cancelled"],
  ]) {
    const channel = new Channel();
    await assert.rejects(sendDirectFile(channel, value, file, options), code(wanted));
    assert.deepEqual(channel.sent, []);
    assert.equal(channel.readyState, "closed");
  }
  const unordered = new Channel(); unordered.ordered = false;
  await assert.rejects(receiveDirectFile(unordered, grant("receiver", bytes), context()), code("unsupported"));
  assert.deepEqual(unordered.sent, []);
  assert.equal(unordered.readyState, "closed");
  const original = globalThis.RTCPeerConnection;
  const made = [];
  globalThis.RTCPeerConnection = class {
    constructor(config) { made.push(config); }
    close() { this.closed = true; }
    createDataChannel(label, options) { this.channel = { label, options }; return this.channel; }
  };
  try {
    assert.throws(() => openDirectFilePeer(grant("sender", bytes, { state: "offered" }), context()), code("invalid_offer"));
    assert.deepEqual(made, []);
    const controller = new AbortController();
    const options = context({ signal: controller.signal });
    const accepted = grant("sender", bytes);
    const { peer, close } = openDirectFilePeer(accepted, options);
    assert.deepEqual(made, [{ iceServers: [], iceTransportPolicy: "all" }]);
    assert.deepEqual(createDirectFileChannel(peer, accepted, options), { label: DIRECT_FILE_LABEL, options: { ordered: true, protocol: DIRECT_FILE_PROTOCOL } });
    assert.throws(() => createDirectFileChannel(peer, accepted, options), code("invalid_offer"));
    assert.throws(() => createDirectFileChannel({}, accepted, options), code("invalid_offer"));
    controller.abort();
    assert.equal(peer.closed, true);
    close();
  } finally {
    if (original === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = original;
  }
});

test("wrong ready ID, malformed or early ACK never reads file; changed file hash prevents any byte send", async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  for (const control of [ctl("ready", "b".repeat(64)), ctl("ack"), ` ${ctl("ready")}`, '{"id":"spoof"}']) {
    const channel = new Channel();
    const file = new TrackedFile([bytes], "team-note.bin");
    const work = assert.rejects(sendDirectFile(channel, grant("sender", bytes), file, context()), code("protocol"));
    channel.inject(control);
    await work;
    assert.equal(file.reads, 0);
    assert.deepEqual(channel.sent, []);
  }
  const channel = new Channel();
  const changed = new File([new Uint8Array([3, 2, 1])], "team-note.bin");
  const work = assert.rejects(sendDirectFile(channel, grant("sender", bytes), changed, context()), code("integrity"));
  channel.inject(ctl("ready"));
  await work;
  assert.deepEqual(channel.sent, []);
});

test("receiver rejects reordered, duplicate, partial, oversized, corrupt and stale frames without ACK or receipt", async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  for (const [frames, wanted] of [
    [[frame(1, bytes)], "protocol"],
    [[frame(0, bytes), frame(0, bytes)], "protocol"],
    [[frame(0, bytes.subarray(0, 2)), ctl("end")], "protocol"],
    [[frame(0, new Uint8Array(DIRECT_FILE_CHUNK_BYTES + 1))], "protocol"],
    [[ctl("end")], "protocol"],
    [[frame(0, new Uint8Array([3, 2, 1])), ctl("end")], "integrity"],
    [[frame(0, bytes), ctl("end", "b".repeat(64))], "protocol"],
  ]) {
    const channel = new Channel();
    const work = assert.rejects(receiveDirectFile(channel, grant("receiver", bytes), context()), code(wanted));
    await wait(0); // local acceptance is now reflected by queued ready
    for (const item of frames) channel.inject(item);
    await work;
    assert.deepEqual(channel.sent, [ctl("ready")]);
    assert.equal(channel.readyState, "closed");
  }
});

test("revoked scope, local abort or missing ACK stops the direct transfer with no retry", async () => {
  const bytes = new Uint8Array([7]);
  const controller = new AbortController();
  const a = new Channel();
  const stopped = assert.rejects(sendDirectFile(a, grant("sender", bytes), new File([bytes], "team-note.bin"), context({ signal: controller.signal })), code("cancelled"));
  controller.abort();
  await stopped;
  assert.deepEqual(a.sent, []);
  const b = new Channel();
  let current = true;
  const revoked = assert.rejects(receiveDirectFile(b, grant("receiver", bytes), context({ isCurrent: () => current })), code("cancelled"));
  await wait(0);
  current = false;
  b.inject(frame(0, bytes));
  await revoked;
  assert.deepEqual(b.sent, [ctl("ready")]);
  const c = new Channel();
  const uncertain = assert.rejects(sendDirectFile(c, grant("sender", bytes), new File([bytes], "team-note.bin"), context({ timeoutMs: 100 })), code("expired"));
  c.inject(ctl("ready"));
  await uncertain;
  assert.equal(c.sent.filter((v) => v === ctl("end")).length, 1);
  assert.equal(c.readyState, "closed");
});
