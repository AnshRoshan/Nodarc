/** One consented direct DM file over an ordered reliable WebRTC data channel.
 * The calling authenticated signaling controller must supply a CURRENT accepted
 * grant and cancel it on DM/session/membership changes. This module does not
 * establish peer identity on its own, persist bytes, or contact a relay.
 */
export const DIRECT_FILE_MAX_BYTES = 16 * 1024 * 1024;
export const DIRECT_FILE_CHUNK_BYTES = 16 * 1024;
export const DIRECT_FILE_LABEL = "cortex-direct-file-v1";
export const DIRECT_FILE_PROTOCOL = "cortex-dm-file-v1";
const BUFFER_HIGH = 256 * 1024;
const BUFFER_LOW = 64 * 1024;
const MAX_DURATION_MS = 120_000;
const HEX64 = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();

type Role = "sender" | "receiver";
export type DirectFileManifest = { name: string; size: number; sha256: string };
export type AcceptedDirectFile = DirectFileManifest & {
  id: string; role: Role; state: "accepted"; expires_at: number;
};
export type DirectFileScope = {
  signal: AbortSignal;
  /** Read only local, currently authenticated controller state. Never trust a peer claim. */
  isCurrent: () => boolean;
  timeoutMs?: number;
  onProgress?: (receivedOrQueuedBytes: number, totalBytes: number) => void;
};
export type DirectFileReceipt = { name: string; blob: Blob; size: number; sha256: string };
export type DirectFileErrorCode = "invalid_offer" | "unsupported" | "cancelled" | "expired" |
  "disconnected" | "protocol" | "integrity" | "io";
export class DirectFileError extends Error {
  code: DirectFileErrorCode;
  constructor(code: DirectFileErrorCode) {
    super({
      invalid_offer: "Direct file offer is invalid or no longer accepted.",
      unsupported: "Direct file transfer requires a supported secure browser and reliable data channel.",
      cancelled: "Direct file transfer was cancelled.",
      expired: "Direct file transfer expired.",
      disconnected: "Direct peer connection closed; delivery was not confirmed.",
      protocol: "Peer sent invalid direct file data; transfer stopped.",
      integrity: "Direct file size or SHA-256 did not match the accepted offer.",
      io: "Direct file transfer could not read or send data.",
    }[code]);
    this.name = "DirectFileError";
    this.code = code;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function validName(name: unknown): name is string {
  if (typeof name !== "string" || !name || name.length > 255 || name.trim() !== name ||
      name === "." || name === ".." || /[\/\\\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/.test(name)) return false;
  const bytes = encoder.encode(name);
  return bytes.length <= 255 && new TextDecoder("utf-8", { fatal: true }).decode(bytes) === name;
}
function validSize(size: unknown): size is number {
  return typeof size === "number" && Number.isSafeInteger(size) && size >= 1 && size <= DIRECT_FILE_MAX_BYTES;
}
function validHash(hash: unknown): hash is string {
  return typeof hash === "string" && HEX64.test(hash);
}
function secureDigest(): SubtleCrypto {
  if (!globalThis.crypto?.subtle) throw new DirectFileError("unsupported");
  return globalThis.crypto.subtle;
}
async function sha256(bytes: ArrayBuffer): Promise<string> {
  try {
    const hash = new Uint8Array(await secureDigest().digest("SHA-256", bytes));
    return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch (error) {
    if (error instanceof DirectFileError) throw error;
    throw new DirectFileError("io");
  }
}

/** Hash only the user's explicitly selected, bounded file before invitation. */
export async function describeDirectFile(file: File): Promise<DirectFileManifest> {
  if (!(file instanceof Blob) || !validName(file.name) || !validSize(file.size)) throw new DirectFileError("invalid_offer");
  secureDigest();
  try {
    const bytes = await file.arrayBuffer();
    if (bytes.byteLength !== file.size) throw new DirectFileError("integrity");
    return { name: file.name, size: file.size, sha256: await sha256(bytes) };
  } catch (error) {
    if (error instanceof DirectFileError) throw error;
    throw new DirectFileError("io");
  }
}

function grantSnapshot(value: AcceptedDirectFile, role: Role): AcceptedDirectFile {
  if (!record(value) || value.state !== "accepted" || value.role !== role || !validHash(value.id) ||
      !validName(value.name) || !validSize(value.size) || !validHash(value.sha256) ||
      !Number.isSafeInteger(value.expires_at)) throw new DirectFileError("invalid_offer");
  if (value.expires_at * 1000 <= Date.now()) throw new DirectFileError("expired");
  return { id: value.id, state: "accepted", role, name: value.name, size: value.size, sha256: value.sha256, expires_at: value.expires_at };
}
function ensureAuthority(grant: AcceptedDirectFile, options: DirectFileScope, deadline: number): void {
  if (Date.now() >= deadline || Date.now() >= grant.expires_at * 1000) throw new DirectFileError("expired");
  if (!options.signal || options.signal.aborted || typeof options.isCurrent !== "function") throw new DirectFileError("cancelled");
  let current = false;
  try { current = options.isCurrent(); } catch { /* inaccessible state is not authority */ }
  if (!current) throw new DirectFileError("cancelled");
}
function deadlineFor(grant: AcceptedDirectFile, options: DirectFileScope): number {
  const timeout = options.timeoutMs ?? MAX_DURATION_MS;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new DirectFileError("expired");
  return Math.min(grant.expires_at * 1000, Date.now() + Math.min(timeout, MAX_DURATION_MS));
}

const localPeers = new WeakMap<RTCPeerConnection, { grant: AcceptedDirectFile; signal: AbortSignal; channelMade: boolean }>();

/** Create a fresh host-candidate-only connection AFTER both consented.
 * Use the returned close() on every scope exit; signal and expiry also close it.
 * No public STUN/TURN, automatic fallback, or media stream is configured.
 */
export function openDirectFilePeer(value: AcceptedDirectFile, options: DirectFileScope): { peer: RTCPeerConnection; close: () => void } {
  const grant = grantSnapshot(value, value?.role === "receiver" ? "receiver" : "sender");
  const deadline = deadlineFor(grant, options);
  ensureAuthority(grant, options, deadline);
  secureDigest();
  if (typeof RTCPeerConnection !== "function") throw new DirectFileError("unsupported");
  let peer: RTCPeerConnection;
  try { peer = new RTCPeerConnection({ iceServers: [], iceTransportPolicy: "all" }); }
  catch { throw new DirectFileError("unsupported"); }
  let closed = false;
  const timer = setTimeout(() => close(), Math.max(0, deadline - Date.now()));
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    options.signal.removeEventListener("abort", close);
    localPeers.delete(peer);
    peer.close();
  }
  options.signal.addEventListener("abort", close, { once: true });
  // Abort may have occurred during browser creation.
  try { ensureAuthority(grant, options, deadline); } catch (error) { close(); throw error; }
  localPeers.set(peer, { grant, signal: options.signal, channelMade: false });
  return { peer, close };
}

export function createDirectFileChannel(peer: RTCPeerConnection, value: AcceptedDirectFile, options: DirectFileScope): RTCDataChannel {
  const grant = grantSnapshot(value, "sender");
  ensureAuthority(grant, options, deadlineFor(grant, options));
  const local = localPeers.get(peer);
  if (!local || local.channelMade || local.signal !== options.signal || local.grant.id !== grant.id ||
      local.grant.role !== "sender" || local.grant.name !== grant.name || local.grant.size !== grant.size ||
      local.grant.sha256 !== grant.sha256 || local.grant.expires_at !== grant.expires_at) throw new DirectFileError("invalid_offer");
  local.channelMade = true; // one in-band channel, no retry on failed creation
  try { return peer.createDataChannel(DIRECT_FILE_LABEL, { ordered: true, protocol: DIRECT_FILE_PROTOCOL }); }
  catch { throw new DirectFileError("unsupported"); }
}

type Control = "ready" | "end" | "ack";
function controlFrame(id: string, type: Control): string { return JSON.stringify({ v: 1, id, type }); }
function parseControl(data: string, id: string): Control {
  if (data.length > 192 || encoder.encode(data).byteLength > 192) throw new DirectFileError("protocol");
  let frame: unknown;
  try { frame = JSON.parse(data); } catch { throw new DirectFileError("protocol"); }
  if (!record(frame) || Object.keys(frame).length !== 3 || frame.v !== 1 || frame.id !== id ||
      (frame.type !== "ready" && frame.type !== "end" && frame.type !== "ack") ||
      data !== controlFrame(id, frame.type)) throw new DirectFileError("protocol");
  return frame.type;
}
function reliableChannel(channel: RTCDataChannel): void {
  if (channel.label !== DIRECT_FILE_LABEL || channel.protocol !== DIRECT_FILE_PROTOCOL ||
      !channel.ordered || channel.negotiated || channel.maxPacketLifeTime !== null || channel.maxRetransmits !== null) {
    throw new DirectFileError("unsupported");
  }
}

class TransferChannel {
  channel: RTCDataChannel;
  grant: AcceptedDirectFile;
  options: DirectFileScope;
  deadline: number;
  failure: DirectFileError | undefined;
  waiter: (() => void) | undefined;
  stopped: Promise<DirectFileError>;
  stop: (error: DirectFileError) => void = () => {};
  timer: ReturnType<typeof setTimeout>;
  completed: () => boolean;
  handle: (data: unknown) => void;
  constructor(channel: RTCDataChannel, grant: AcceptedDirectFile, options: DirectFileScope,
              handle: (data: unknown) => void, completed: () => boolean) {
    this.channel = channel;
    this.grant = grant;
    this.options = options;
    this.deadline = deadlineFor(grant, options);
    this.handle = handle;
    this.completed = completed;
    ensureAuthority(grant, options, this.deadline);
    reliableChannel(channel);
    secureDigest();
    this.stopped = new Promise((resolve) => { this.stop = resolve; });
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = BUFFER_LOW;
    channel.addEventListener("open", this.wake);
    channel.addEventListener("bufferedamountlow", this.wake);
    channel.addEventListener("message", this.onMessage);
    channel.addEventListener("close", this.onClose);
    channel.addEventListener("error", this.onError);
    options.signal.addEventListener("abort", this.onAbort, { once: true });
    this.timer = setTimeout(() => this.fail("expired"), Math.max(0, this.deadline - Date.now()));
    if (options.signal.aborted) this.fail("cancelled");
  }
  wake = () => { const notify = this.waiter; this.waiter = undefined; notify?.(); };
  fail(code: DirectFileErrorCode) {
    if (!this.failure) { this.failure = new DirectFileError(code); this.stop(this.failure); }
    this.wake();
  }
  onAbort = () => this.fail("cancelled");
  onError = () => this.fail("disconnected");
  onClose = () => { if (!this.completed()) this.fail("disconnected"); else this.wake(); };
  onMessage = (event: MessageEvent) => {
    if (this.failure) return;
    try {
      ensureAuthority(this.grant, this.options, this.deadline);
      this.handle(event.data);
      this.wake();
    } catch (error) { this.fail(error instanceof DirectFileError ? error.code : "protocol"); }
  };
  check() {
    ensureAuthority(this.grant, this.options, this.deadline);
    if (this.failure) throw this.failure;
  }
  async until(predicate: () => boolean): Promise<void> {
    for (;;) {
      this.check();
      if (predicate()) return;
      if (this.channel.readyState === "closed" || this.channel.readyState === "closing") throw new DirectFileError("disconnected");
      await new Promise<void>((resolve) => { this.waiter = resolve; });
    }
  }
  async abortable<T>(work: Promise<T>): Promise<T> {
    const value = await Promise.race([work, this.stopped.then((error) => { throw error; })]);
    this.check();
    return value;
  }
  send(data: string | ArrayBuffer) {
    this.check();
    if (this.channel.readyState !== "open") throw new DirectFileError("disconnected");
    try { if (typeof data === "string") this.channel.send(data); else this.channel.send(data); }
    catch { throw new DirectFileError("io"); }
  }
  progress(bytes: number) { this.options.onProgress?.(bytes, this.grant.size); }
  close() {
    clearTimeout(this.timer);
    this.options.signal.removeEventListener("abort", this.onAbort);
    this.channel.removeEventListener("open", this.wake);
    this.channel.removeEventListener("bufferedamountlow", this.wake);
    this.channel.removeEventListener("message", this.onMessage);
    this.channel.removeEventListener("close", this.onClose);
    this.channel.removeEventListener("error", this.onError);
    this.wake();
    this.channel.close();
  }
}

// Install sender listeners as soon as creating its data channel, before SDP
// negotiation/open. Only the explicitly accepted receiver's ready frame can
// release file bytes; ordered frames carry exact offsets, not filenames or URLs.
export async function sendDirectFile(channel: RTCDataChannel, value: AcceptedDirectFile, file: File, options: DirectFileScope): Promise<void> {
  let scope: TransferChannel | undefined;
  try {
    const grant = grantSnapshot(value, "sender");
    if (!(file instanceof Blob) || file.name !== grant.name || file.size !== grant.size) throw new DirectFileError("invalid_offer");
    let ready = false, endSent = false, ack = false;
    scope = new TransferChannel(channel, grant, options, (data) => {
      if (typeof data !== "string") throw new DirectFileError("protocol");
      const type = parseControl(data, grant.id);
      if (type === "ready" && !ready && !endSent) ready = true;
      else if (type === "ack" && endSent && !ack) ack = true;
      else throw new DirectFileError("protocol");
    }, () => ack);
    await scope.until(() => channel.readyState === "open" && ready);
    const source = await scope.abortable(file.arrayBuffer());
    if (source.byteLength !== grant.size || await scope.abortable(sha256(source)) !== grant.sha256) throw new DirectFileError("integrity");
    const bytes = new Uint8Array(source);
    for (let offset = 0; offset < bytes.byteLength;) {
      const count = Math.min(DIRECT_FILE_CHUNK_BYTES, bytes.byteLength - offset);
      await scope.until(() => channel.bufferedAmount + 4 + count <= BUFFER_HIGH);
      const frame = new ArrayBuffer(4 + count);
      new DataView(frame).setUint32(0, offset); // network byte order
      new Uint8Array(frame, 4).set(bytes.subarray(offset, offset + count));
      scope.send(frame);
      offset += count;
      scope.progress(offset); // locally queued, not proof of recipient's download
    }
    endSent = true;
    scope.send(controlFrame(grant.id, "end"));
    await scope.until(() => ack);
    // Sender success means the peer acknowledged verified bytes, never that
    // the peer opened/saved the file or will retain it after transfer.
  } catch (error) {
    throw error instanceof DirectFileError ? error : new DirectFileError("io");
  } finally { if (scope) scope.close(); else channel.close(); }
}

// Call only after the local human explicitly accepted this exact manifest.
// A caller must display this receipt as a separate, explicit download action.
export async function receiveDirectFile(channel: RTCDataChannel, value: AcceptedDirectFile, options: DirectFileScope): Promise<DirectFileReceipt> {
  let scope: TransferChannel | undefined;
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  try {
    const grant = grantSnapshot(value, "receiver");
    let ready = false, end = false, ackQueued = false, received = 0;
    scope = new TransferChannel(channel, grant, options, (data) => {
      if (!ready || end) throw new DirectFileError("protocol");
      if (typeof data === "string") {
        if (parseControl(data, grant.id) !== "end" || received !== grant.size) throw new DirectFileError("protocol");
        end = true;
        return;
      }
      if (!(data instanceof ArrayBuffer) || !bytes || data.byteLength < 5 || data.byteLength > 4 + DIRECT_FILE_CHUNK_BYTES) throw new DirectFileError("protocol");
      const expectedCount = Math.min(DIRECT_FILE_CHUNK_BYTES, grant.size - received);
      if (new DataView(data).getUint32(0) !== received || data.byteLength - 4 !== expectedCount) throw new DirectFileError("protocol");
      bytes.set(new Uint8Array(data, 4), received);
      received += expectedCount;
      scope?.progress(received);
    }, () => ackQueued);
    await scope.until(() => channel.readyState === "open");
    // Allocate only the known, bounded accepted byte count; never accept a
    // remote announced length, MIME type, filename or download URL.
    const buffer = new ArrayBuffer(grant.size);
    bytes = new Uint8Array(buffer);
    ready = true;
    scope.send(controlFrame(grant.id, "ready"));
    await scope.until(() => end);
    if (await scope.abortable(sha256(buffer)) !== grant.sha256) throw new DirectFileError("integrity");
    channel.bufferedAmountLowThreshold = 0;
    scope.send(controlFrame(grant.id, "ack"));
    ackQueued = true;
    // Give the tiny acknowledgement a chance to drain. Normal peer closure
    // after queued ACK is fine for locally verified bytes; if acknowledgement
    // is lost, the sender cannot claim delivery. No automatic retry.
    await scope.until(() => channel.bufferedAmount === 0 || channel.readyState !== "open");
    return { name: grant.name, size: grant.size, sha256: grant.sha256,
      blob: new Blob([buffer], { type: "application/octet-stream" }) };
  } catch (error) {
    throw error instanceof DirectFileError ? error : new DirectFileError("io");
  } finally { bytes = undefined; if (scope) scope.close(); else channel.close(); }
}
