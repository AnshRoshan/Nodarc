import type {
  AcceptedDirectFile, DirectFileManifest, DirectFileReceipt, DirectFileScope,
} from "./directDmTransfer";

// Display the network-address disclosure and obtain explicit consent from each
// participant before invoking invite/accept. Never resume after reload.
export const DIRECT_IP_CONSENT = "direct-ip-v1" as const;
/** The attempted action did not start. No hash, request or peer was created
 * by that attempt. This is not a retry signal after an uncertain response. */
export class DirectDmActionBusy extends Error {}
const LEASE_MS = 5000;
const POLL_MS = 1000;
const MAX_TRANSFER_MS = 120_000;
const HEX64 = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
type Consent = typeof DIRECT_IP_CONSENT;
type Role = "sender" | "receiver";
type Kind = "offer" | "answer" | "candidate";
type SignalEvent = { seq: number; kind: Kind; payload: string };
type Grant = DirectFileManifest & {
  id: string; role: Role; state: "offered" | "accepted"; expires_at: number;
};
type Mailbox = Grant & { events: SignalEvent[]; next_cursor: number };
export type DirectDmAction =
  | ({ action: "invite"; consent: Consent } & DirectFileManifest)
  | { action: "accept"; id: string; consent: Consent }
  | { action: "decline" | "leave"; id: string }
  | { action: "poll"; id: string; cursor: number }
  | { action: "signal"; id: string; kind: Kind; payload: string };

export type DirectDmScope = {
  viewerId: number; peerId: number; orgId: number;
  /** Abort synchronously on unmount, DM/org/account change, logout or hidden pane. */
  signal: AbortSignal;
  /** Recheck same live viewer, org, DM peer and active visible pane. */
  isCurrent: () => boolean;
};
type Request = (action: DirectDmAction | undefined, signal: AbortSignal) => Promise<unknown>;
type EncFetch = (path: string, opts: {
  method: string; headers?: Record<string, string>; body?: unknown; signal: AbortSignal;
}) => Promise<unknown>;

/** Existing encrypted, cookie-authenticated same-origin path. Never put
 * a transfer ID, manifest, ICE candidate, SDP, or secret in a URL. */
export function directDmRequests(scope: DirectDmScope, fetch: EncFetch): Request {
  const ids = [scope.viewerId, scope.peerId, scope.orgId];
  if (ids.some((v) => !Number.isSafeInteger(v) || v <= 0) || scope.viewerId === scope.peerId) {
    throw new Error("Invalid direct DM scope");
  }
  const path = `/api/dm-transfer?with=${scope.peerId}&org=${scope.orgId}`;
  // Keep the displayed viewer bound to each request, even when another
  // tab changes the browser's current session cookie.
  const viewer = String(scope.viewerId);
  return (action, signal) => action
    ? fetch(path, { method: "POST", headers: {"X-Cortex-Transfer-Viewer": viewer, "X-Cortex-Transfer-Action": "1"}, body: action, signal })
    : fetch(path, { method: "GET", headers: {"X-Cortex-Transfer-Viewer": viewer}, signal });
}

type Transport = {
  describeDirectFile(file: File): Promise<DirectFileManifest>;
  openDirectFilePeer(grant: AcceptedDirectFile, scope: DirectFileScope): { peer: RTCPeerConnection; close(): void };
  createDirectFileChannel(peer: RTCPeerConnection, grant: AcceptedDirectFile, scope: DirectFileScope): RTCDataChannel;
  sendDirectFile(channel: RTCDataChannel, grant: AcceptedDirectFile, file: File, scope: DirectFileScope): Promise<void>;
  receiveDirectFile(channel: RTCDataChannel, grant: AcceptedDirectFile, scope: DirectFileScope): Promise<DirectFileReceipt>;
};
export type DirectDmView = {
  state: "checking" | "idle" | "incoming" | "waiting" | "busy-elsewhere" | "negotiating" |
    "transferring" | "sent" | "received" | "failed" | "cancelled" | "closed";
  transfer?: Readonly<Grant>;
  progress?: number;
  message?: string;
};

function record(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function hex(v: unknown): v is string { return typeof v === "string" && HEX64.test(v); }
function validName(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= 255 &&
    encoder.encode(v).length <= 255 && v.trim() === v && v !== "." && v !== ".." &&
    !/[\/\\\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/.test(v) &&
    new TextDecoder("utf-8", { fatal: true }).decode(encoder.encode(v)) === v;
}
function manifest(v: Record<string, unknown>): v is Record<string, unknown> & DirectFileManifest {
  return validName(v.name) && typeof v.size === "number" && Number.isSafeInteger(v.size) &&
    v.size > 0 && v.size <= 16 * 1024 * 1024 && hex(v.sha256);
}
function snapshot(v: Grant): Grant {
  return { id: v.id, role: v.role, state: v.state, name: v.name, size: v.size,
    sha256: v.sha256, expires_at: v.expires_at };
}
function same(a: Grant, b: Grant): boolean {
  return a.id === b.id && a.role === b.role && a.name === b.name && a.size === b.size && a.sha256 === b.sha256;
}
function parseMailbox(value: unknown, cursor: number): Mailbox | null {
  if (!record(value) || !("transfer" in value)) throw new Error("Invalid transfer status");
  const v = value.transfer;
  if (v === null) return null;
  if (!record(v) || !manifest(v) || !hex(v.id) || (v.role !== "sender" && v.role !== "receiver") ||
      (v.state !== "offered" && v.state !== "accepted") || typeof v.expires_at !== "number" ||
      !Number.isSafeInteger(v.expires_at) || v.expires_at <= 0 ||
      !Array.isArray(v.events) || v.events.length > 64 ||
      (v.state === "offered" && v.events.length !== 0) || v.next_cursor !== cursor + v.events.length ||
      cursor + v.events.length > 64) throw new Error("Invalid transfer status");
  let bytes = 0;
  const events = v.events.map((event, i): SignalEvent => {
    if (!record(event) || event.seq !== cursor + i + 1 ||
        (event.kind !== "offer" && event.kind !== "answer" && event.kind !== "candidate") ||
        typeof event.payload !== "string" || (bytes += encoder.encode(event.payload).byteLength) > 64 * 1024) {
      throw new Error("Invalid transfer mailbox");
    }
    return { seq: event.seq, kind: event.kind, payload: event.payload };
  });
  return { id: v.id, role: v.role, state: v.state, name: v.name, size: v.size,
    sha256: v.sha256, expires_at: v.expires_at, events, next_cursor: cursor + events.length };
}
export const DIRECT_INVITE_CHECK_MS = 6000;
const DIRECT_INVITE_TIMEOUT_MS = 3000;

/** Read the current DM offer status only. Retain a boolean, not a manifest,
 * candidate, invitation ID or filename, outside the explicitly opened panel.
 * Never create a controller, renew a server lease or perform an action here. */
export function watchIncomingDirectDmOffer(
  scope: DirectDmScope,
  status: (signal: AbortSignal) => Promise<unknown>,
  changed: (incoming: boolean) => void,
): () => void {
  let stopped = false;
  let request: AbortController | undefined;
  let next: ReturnType<typeof setTimeout> | undefined;
  let freshness: ReturnType<typeof setTimeout> | undefined;
  const current = () => {
    try { return !stopped && !scope.signal.aborted && scope.isCurrent(); }
    catch { return false; }
  };
  const publish = (incoming: boolean) => {
    try { changed(incoming); } catch { /* indicator is not authority */ }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(next);
    clearTimeout(freshness);
    request?.abort();
    scope.signal.removeEventListener("abort", stop);
    publish(false);
  };
  async function poll() {
    if (!current()) { stop(); return; }
    const local = new AbortController();
    request = local;
    const timeout = setTimeout(() => local.abort(), DIRECT_INVITE_TIMEOUT_MS);
    const interrupted = new Promise<never>((_, reject) => local.signal.addEventListener(
      "abort", () => reject(new Error("Direct offer status stopped")), { once: true }));
    const pending = Promise.resolve().then(() => {
      if (!current() || local.signal.aborted) throw new Error("Direct offer status stopped");
      return status(local.signal);
    });
    try {
      const value = await Promise.race([pending, interrupted]);
      if (!current() || local.signal.aborted) return;
      const offer = parseMailbox(value, 0);
      const now = Date.now();
      const expiry = offer?.role === "receiver" && offer.state === "offered" && !offer.events.length
        ? Math.min(offer.expires_at * 1000, now + DIRECT_INVITE_CHECK_MS + DIRECT_INVITE_TIMEOUT_MS)
        : 0;
      clearTimeout(freshness);
      publish(expiry > now);
      if (expiry > now) freshness = setTimeout(() => publish(false), expiry - now);
    } catch {
      if (current()) { clearTimeout(freshness); publish(false); }
    } finally {
      clearTimeout(timeout);
      const finished = () => {
        request = undefined;
        if (current()) next = setTimeout(() => void poll(), DIRECT_INVITE_CHECK_MS);
        else stop();
      };
      // A transport which ignores abort must not accumulate additional polls.
      // Hide the marker at timeout, but wait for the actual request to settle
      // before scheduling another check in this visit.
      if (local.signal.aborted) void pending.then(finished, finished);
      else finished();
    }
  }
  scope.signal.addEventListener("abort", stop, { once: true });
  void poll();
  return stop;
}

function hostCandidate(value: string): boolean {
  if (encoder.encode(value).length > 2048 || !value.startsWith("candidate:") || /[\x00-\x1f\x7f-\x9f]/.test(value)) return false;
  const words = value.split(/ +/);
  const typ = words.indexOf("typ");
  return typ > 0 && words[typ + 1] === "host" && words.lastIndexOf("typ") === typ;
}
function signalSdp(value: unknown): string {
  if (typeof value !== "string" || encoder.encode(value).length > 16 * 1024 ||
      !/^v=0\r?\n/.test(value) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(value)) {
    throw new Error("Invalid direct SDP");
  }
  let sections = 0;
  for (const line of value.split(/\r?\n/)) {
    if (/^m=/i.test(line)) {
      if (!/^m=application\s/.test(line)) throw new Error("Unexpected media section");
      sections++;
    }
    if (/^a=candidate:/i.test(line) && (!line.startsWith("a=candidate:") || !hostCandidate(line.slice(2)))) {
      throw new Error("Unexpected ICE candidate");
    }
  }
  if (sections !== 1) throw new Error("Invalid data channel SDP");
  return value;
}
function signalCandidate(value: unknown): RTCIceCandidateInit {
  if (!record(value) || Object.keys(value).some((key) =>
    !["candidate", "sdpMid", "sdpMLineIndex", "usernameFragment"].includes(key)) ||
      typeof value.candidate !== "string" || !hostCandidate(value.candidate) ||
      (value.sdpMid == null && value.sdpMLineIndex == null) ||
      (value.sdpMid != null && (typeof value.sdpMid !== "string" || !value.sdpMid ||
        encoder.encode(value.sdpMid).length > 64 || /[\x00-\x1f\x7f-\x9f]/.test(value.sdpMid))) ||
      (value.sdpMLineIndex != null && value.sdpMLineIndex !== 0) ||
      (value.usernameFragment != null && (typeof value.usernameFragment !== "string" ||
        encoder.encode(value.usernameFragment).length > 256 || /[\x00-\x1f\x7f-\x9f]/.test(value.usernameFragment)))) {
    throw new Error("Invalid direct ICE candidate");
  }
  const candidate: RTCIceCandidateInit = { candidate: value.candidate,
    sdpMid: value.sdpMid as string | null | undefined, sdpMLineIndex: value.sdpMLineIndex as number | null | undefined,
    usernameFragment: value.usernameFragment as string | null | undefined };
  if (encoder.encode(JSON.stringify(candidate)).length > 2048) throw new Error("Invalid direct ICE candidate");
  return candidate;
}

/** One local, one-shot controller. Start only in a visible authenticated DM.
 * Discovered accepted status never creates a peer. Consumers must dispose on
 * scope transitions; a watchdog also checks scope and lease during every phase. */
export class DirectDmController {
  private request: Request;
  private transport: Transport;
  private scope: DirectDmScope;
  private changed: (view: DirectDmView) => void;
  private abort = new AbortController();
  private view: DirectDmView = { state: "checking" };
  private running = false;
  private stopped = false;
  private disposed = false;
  private busy = false;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private watchdog: ReturnType<typeof setInterval> | undefined;
  private grant: Grant | undefined;
  private file: File | undefined;
  private receipt: DirectFileReceipt | undefined;
  private peer: RTCPeerConnection | undefined;
  private closer: (() => void) | undefined;
  private active: AcceptedDirectFile | undefined;
  private channelScope: DirectFileScope | undefined;
  private pendingChannel: RTCDataChannel | undefined;
  private cursor = 0;
  private localDescriptionApplied = false;
  private localDescriptionSent = false;
  private remoteDescriptionSet = false;
  private channelSeen = false;
  private outgoing: string[] = [];
  private sentCount = 0;
  private sentBytes = 0;
  private leaseAt = 0;
  private deadline = 0;
  constructor(scope: DirectDmScope, request: Request, transport: Transport, changed: (view: DirectDmView) => void = () => {}) {
    this.scope = scope;
    this.request = request;
    this.transport = transport;
    this.changed = changed;
  }

  get current(): DirectDmView {
    if (!this.scopeCurrent()) return { state: "closed" };
    return { ...this.view, transfer: this.view.transfer ? { ...this.view.transfer } : undefined };
  }
  private publish(view: DirectDmView) {
    this.view = view;
    try { this.changed(this.current); } catch { /* observer is not authority */ }
  }
  private scopeCurrent(): boolean {
    try { return !this.disposed && !this.scope.signal.aborted && this.scope.isCurrent() &&
      (typeof document === "undefined" || !document.hidden); }
    catch { return false; }
  }
  private authorized(): boolean {
    return !this.stopped && !this.abort.signal.aborted && this.scopeCurrent() &&
      (!this.grant || Date.now() < this.grant.expires_at * 1000) &&
      (!this.active || (performance.now() < this.deadline && performance.now() - this.leaseAt < LEASE_MS));
  }
  private check() { if (!this.authorized()) throw new Error("Direct transfer authority lost"); }
  private checkVisible = () => { if (!this.scopeCurrent()) this.dispose(); };
  private watch = () => {
    if (!this.scopeCurrent()) { this.dispose(); return; }
    if (!this.stopped && (this.grant || this.active) && !this.authorized()) this.fail();
  };
  private closePeer() {
    const peer = this.peer;
    peer?.removeEventListener("icecandidate", this.candidate);
    peer?.removeEventListener("datachannel", this.dataChannel);
    peer?.removeEventListener("connectionstatechange", this.connectionChange);
    this.peer = undefined;
    this.abort.abort();
    this.pendingChannel?.close();
    this.pendingChannel = undefined;
    try { this.closer?.(); } catch { /* already closed */ }
    this.closer = undefined;
    this.channelScope = undefined;
    this.active = undefined;
    this.file = undefined;
    this.outgoing = [];
    this.grant = undefined;
  }
  private stop(view: DirectDmView, receipt?: DirectFileReceipt) {
    if (this.stopped || this.disposed) return;
    this.stopped = true;
    clearInterval(this.pollTimer);
    this.closePeer();
    this.receipt = receipt; // verified, inert, in memory; no auto save
    this.publish(view);
    if (!receipt) {
      clearInterval(this.watchdog);
      // Keep the scope abort and visibility observers to clear terminal views.
    }
  }
  private fail() {
    this.stop({ state: "failed", message: "Direct transfer stopped. Delivery is not confirmed; no retry or fallback was attempted." });
  }
  private detach() {
    clearInterval(this.watchdog);
    this.scope.signal.removeEventListener("abort", this.dispose);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.checkVisible);
  }
  dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    this.stopped = true;
    clearInterval(this.pollTimer);
    this.detach();
    this.receipt = undefined;
    this.closePeer();
    this.publish({ state: "closed" });
  };
  /** Separate, explicit save step: return the verified receipt once, only
   * while the original local DM still matches. Never render the blob. */
  takeReceipt(): DirectFileReceipt | undefined {
    if (!this.scopeCurrent()) { this.dispose(); return undefined; }
    const receipt = this.receipt;
    this.receipt = undefined;
    if (receipt) this.dispose();
    return receipt;
  }

  private async perform(work: () => Promise<void>): Promise<void> {
    if (this.stopped) return;
    if (this.busy) throw new DirectDmActionBusy("Direct transfer status is updating");
    this.busy = true;
    try { this.check(); await work(); }
    catch { if (!this.stopped) this.fail(); }
    finally { this.busy = false; }
  }
  private call = async (action?: DirectDmAction): Promise<unknown> => {
    this.check();
    const local = new AbortController();
    const abort = () => local.abort();
    const limit = setTimeout(abort, LEASE_MS);
    this.abort.signal.addEventListener("abort", abort, { once: true });
    const interrupted = new Promise<never>((_, reject) => local.signal.addEventListener("abort", () => reject(new Error("Transfer request stopped")), { once: true }));
    try {
      const value = await Promise.race([this.request(action, local.signal), interrupted]);
      this.check();
      if (local.signal.aborted) throw new Error("Stale transfer request");
      return value;
    } finally { clearTimeout(limit); this.abort.signal.removeEventListener("abort", abort); }
  };
  async start(): Promise<void> {
    if (this.running || this.stopped) throw new Error("Direct transfer controller already used");
    this.running = true;
    if (!this.scopeCurrent()) { this.dispose(); return; }
    this.scope.signal.addEventListener("abort", this.dispose, { once: true });
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.checkVisible);
    this.watchdog = setInterval(this.watch, 200);
    this.pollTimer = setInterval(() => { if (!this.busy && !this.stopped) void this.refresh(); }, POLL_MS);
    await this.refresh();
  }

  async invite(file: File, consent: Consent): Promise<void> {
    if (!this.running || this.view.state !== "idle" || consent !== DIRECT_IP_CONSENT) throw new Error("Invite requires explicit consent and an idle DM");
    await this.perform(async () => {
      const description = await this.transport.describeDirectFile(file);
      this.check();
      const result = parseMailbox(await this.call({ action: "invite", consent, ...description }), 0);
      if (!result || result.role !== "sender" || result.state !== "offered" || result.events.length ||
          result.name !== description.name || result.size !== description.size || result.sha256 !== description.sha256) throw new Error("Invalid invitation");
      this.grant = snapshot(result);
      this.file = file;
      this.check();
      this.publish({ state: "waiting", transfer: snapshot(result) });
    });
  }
  async accept(id: string, consent: Consent): Promise<void> {
    const offer = this.view.transfer;
    if (!this.running || consent !== DIRECT_IP_CONSENT || this.view.state !== "incoming" ||
        !offer || offer.id !== id || offer.role !== "receiver" || offer.expires_at * 1000 <= Date.now()) throw new Error("Accept requires the current invitation and explicit consent");
    await this.perform(async () => {
      this.grant = snapshot(offer);
      const result = parseMailbox(await this.call({ action: "accept", id, consent }), 0);
      if (!result || !same(offer, result) || result.state !== "accepted" || result.events.length) throw new Error("Invalid acceptance");
      this.grant = snapshot(result);
      await this.pollAcceptedOrWaiting();
    });
  }
  /** Decline/cancel is user-triggered. Local peer stops before the one-shot
   * server leave attempt. No new action on scope loss. */
  async cancel(id: string, action: "decline" | "leave"): Promise<void> {
    if (!this.scopeCurrent()) { this.dispose(); return; }
    // A stale click must neither decline a replacement invitation nor discard
    // a verified receipt that finished before React rendered its save action.
    if (this.stopped) return;
    const displayed = this.view.transfer;
    const allowed = action === "decline"
      ? !this.grant && this.view.state === "incoming" && displayed?.role === "receiver"
      : action === "leave" && this.grant?.id === id &&
        ["waiting", "negotiating", "transferring"].includes(this.view.state);
    if (!displayed || displayed.id !== id || !allowed) throw new Error("Direct transfer status changed");
    this.stop({ state: "cancelled" });
    const cancel = new AbortController();
    const abort = () => cancel.abort();
    const timeout = setTimeout(abort, LEASE_MS);
    const visibility = setInterval(() => { if (!this.scopeCurrent()) abort(); }, 100);
    this.scope.signal.addEventListener("abort", abort, { once: true });
    try {
      if (this.scopeCurrent()) {
        const interrupted = new Promise<void>((resolve) => cancel.signal.addEventListener("abort", () => resolve(), { once: true }));
        await Promise.race([this.request({ action, id }, cancel.signal), interrupted]);
      }
    } catch { /* server lease expires; local cancellation already happened */ }
    finally { clearTimeout(timeout); clearInterval(visibility); this.scope.signal.removeEventListener("abort", abort); }
  }
  async refresh(): Promise<void> {
    if (!this.running || this.stopped || this.busy) return;
    await this.perform(async () => {
      if (this.grant) { await this.pollAcceptedOrWaiting(); return; }
      const found = parseMailbox(await this.call(), 0);
      if (found?.events.length) throw new Error("Unexpected status events");
      if (!found || found.expires_at * 1000 <= Date.now()) { this.publish({ state: "idle" }); return; }
      if (found.state === "offered" && found.role === "receiver") this.publish({ state: "incoming", transfer: snapshot(found) });
      else this.publish({ state: "busy-elsewhere", message: "A transfer exists in another tab or session. It cannot be resumed here." });
    });
  }
  private async pollAcceptedOrWaiting(): Promise<void> {
    const original = this.grant;
    if (!original) throw new Error("No consented transfer");
    const requestedAt = performance.now();
    const result = parseMailbox(await this.call({ action: "poll", id: original.id, cursor: this.cursor }), this.cursor);
    if (!result || !same(original, result) ||
        (original.state === "accepted" && (result.state !== "accepted" || original.expires_at !== result.expires_at))) throw new Error("Transfer authorization changed");
    if (result.state === "offered") {
      if (!this.file || result.role !== "sender" || result.expires_at !== original.expires_at) throw new Error("Offer changed");
      return;
    }
    if (performance.now() - requestedAt >= LEASE_MS) throw new Error("Stale transfer lease");
    this.grant = snapshot(result);
    this.leaseAt = requestedAt;
    if (!this.active) await this.openPeer({ ...snapshot(result), state: "accepted" });
    this.check();
    for (const event of result.events) {
      await this.applyEvent(event);
      this.check();
      this.cursor = event.seq; // advance only after successful processing
    }
    if (this.cursor !== result.next_cursor) throw new Error("Invalid cursor");
    await this.flushCandidates();
  }

  private async openPeer(grant: AcceptedDirectFile) {
    if (grant.role === "sender" && !this.file) throw new Error("No local file invitation");
    this.active = grant;
    this.deadline = performance.now() + Math.min(grant.expires_at * 1000 - Date.now(), MAX_TRANSFER_MS);
    this.check();
    const scope: DirectFileScope = {
      signal: this.abort.signal, isCurrent: () => this.authorized() && this.active === grant,
      timeoutMs: Math.max(1, this.deadline - performance.now()),
      onProgress: (bytes) => {
        if (this.authorized()) this.publish({ state: "transferring", transfer: snapshot(grant), progress: bytes });
      },
    };
    this.channelScope = scope;
    const opened = this.transport.openDirectFilePeer(grant, scope);
    this.peer = opened.peer; this.closer = opened.close;
    this.peer.addEventListener("icecandidate", this.candidate);
    this.peer.addEventListener("datachannel", this.dataChannel);
    this.peer.addEventListener("connectionstatechange", this.connectionChange);
    this.publish({ state: "negotiating", transfer: snapshot(grant) });
    if (grant.role === "sender") {
      const channel = this.transport.createDirectFileChannel(this.peer, grant, scope);
      this.channelSeen = true;
      void this.transport.sendDirectFile(channel, grant, this.file!, scope).then(() => {
        if (!this.authorized()) { this.fail(); return; }
        this.stop({ state: "sent", message: "Recipient acknowledged verified bytes. Disk save is not confirmed." });
      }).catch(() => this.fail());
      const offer = await this.peer.createOffer();
      this.check();
      await this.sendDescription("offer", offer);
    }
  }
  private candidate = (event: RTCPeerConnectionIceEvent) => {
    if (!this.active || !this.authorized()) return;
    if (!event.candidate || !event.candidate.candidate || !hostCandidate(event.candidate.candidate)) return;
    try {
      const payload = JSON.stringify(signalCandidate(event.candidate.toJSON()));
      if (this.outgoing.length + this.sentCount >= 64) throw new Error("ICE limit");
      this.outgoing.push(payload);
    } catch { this.fail(); }
  };
  private dataChannel = (event: RTCDataChannelEvent) => {
    if (!this.active || !this.channelScope || !this.authorized() || this.active.role !== "receiver" ||
        this.channelSeen || !this.remoteDescriptionSet || !this.localDescriptionApplied) {
      event.channel.close(); this.fail(); return;
    }
    this.channelSeen = true;
    // The remote may receive the answer before its HTTP acknowledgement returns.
    // Hold that one channel only; don't permit bytes until ack is received.
    this.pendingChannel = event.channel;
    try { this.startReceiving(); } catch { this.fail(); }
  };
  private startReceiving() {
    if (!this.localDescriptionSent || !this.pendingChannel) return;
    this.check();
    const grant = this.active!, scope = this.channelScope!, channel = this.pendingChannel;
    this.pendingChannel = undefined;
    void this.transport.receiveDirectFile(channel, grant, scope).then((receipt) => {
      if (!this.authorized() || receipt.name !== grant.name || receipt.size !== grant.size ||
          receipt.sha256 !== grant.sha256 || receipt.blob.size !== grant.size ||
          receipt.blob.type !== "application/octet-stream") { this.fail(); return; }
      this.stop({ state: "received", transfer: snapshot(grant), message: "Verified file ready to save explicitly." }, receipt);
    }).catch(() => this.fail());
  }
  private connectionChange = () => {
    if (this.peer && ["failed", "disconnected", "closed"].includes(this.peer.connectionState)) this.fail();
  };
  private async sendSignal(kind: Kind, payload: string) {
    this.check();
    if (!this.active || ++this.sentCount > 64 || (this.sentBytes += encoder.encode(payload).length) > 64 * 1024) throw new Error("Signal limit");
    const response = await this.call({ action: "signal", id: this.active.id, kind, payload });
    if (!record(response) || response.ok !== true) throw new Error("Signal not acknowledged");
  }
  private async sendDescription(kind: "offer" | "answer", description: RTCSessionDescriptionInit) {
    this.check();
    if (!this.peer || this.localDescriptionSent || description.type !== kind) throw new Error("Invalid local description order");
    const sdp = signalSdp(description.sdp);
    await this.peer.setLocalDescription({ type: kind, sdp });
    this.check();
    this.localDescriptionApplied = true;
    await this.sendSignal(kind, sdp);
    this.localDescriptionSent = true;
    if (kind === "answer") this.startReceiving();
  }
  private async flushCandidates() {
    if (!this.localDescriptionSent) return;
    while (this.outgoing.length) {
      this.check();
      await this.sendSignal("candidate", this.outgoing.shift()!);
    }
  }
  private async applyEvent(event: SignalEvent) {
    this.check();
    const peer = this.peer, grant = this.active;
    if (!peer || !grant || event.seq !== this.cursor + 1) throw new Error("Unexpected signal");
    if (event.kind === "candidate") {
      if (!this.remoteDescriptionSet) throw new Error("Candidate before remote description");
      if (encoder.encode(event.payload).length > 2048) throw new Error("Invalid candidate length");
      await peer.addIceCandidate(signalCandidate(JSON.parse(event.payload)));
      this.check();
      return;
    }
    const expected = grant.role === "sender" ? "answer" : "offer";
    if (event.kind !== expected || this.remoteDescriptionSet || (grant.role === "sender" && !this.localDescriptionSent)) throw new Error("Unexpected remote description");
    await peer.setRemoteDescription({ type: expected, sdp: signalSdp(event.payload) });
    this.check();
    this.remoteDescriptionSet = true;
    if (grant.role === "receiver") {
      const answer = await peer.createAnswer();
      this.check();
      await this.sendDescription("answer", answer);
    }
  }
}
