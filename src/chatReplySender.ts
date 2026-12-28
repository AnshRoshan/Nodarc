// Explicit ordinary reply creation, not a new channel or quote copy.
import { assessChatBody } from "./chatMessageBudget.ts";
const MAX_ENVELOPE_BYTES = 32 * 1024;
const encoder = new TextEncoder();
export type ChatReplyScope = {
  viewer: string; orgId: number;
  target: { kind: "group" | "dm"; id: number };
  signal: AbortSignal;
  /** Must match the current authenticated conversation incarnation. */
  isCurrent: () => boolean;
};
/** The caller supplies only the already admitted same-conversation live or
 * historical message IDs for this exact scope object. No parent text needed. */
export type ReplySource = {
  scope: ChatReplyScope;
  messages: readonly { id: number }[];
};
export type ReplySelection = Readonly<{ parentId: number }>;
type ReplyPayload = { parent_id: number; body: string; org?: number };
type Request = (parentId: number, text: string, signal: AbortSignal) => Promise<unknown>;
type EncFetch = (path: string, opts: {
  method: "POST"; headers: Record<string, string>; body: ReplyPayload; signal: AbortSignal;
}) => Promise<unknown>;
export type ReplySendResult =
  | { state: "sent"; message_id: number; reply_to: number; isCurrent: () => boolean }
  | { state: "not-sent"; reason: "invalid" | "stale" | "busy" | "parent-unavailable" | "access-denied" }
  | { state: "uncertain"; message: string };

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function validScope(scope: ChatReplyScope): boolean {
  return typeof scope.viewer === "string" && scope.viewer.length > 0 && positive(scope.orgId) &&
    positive(scope.target.id) && (scope.target.kind === "group" || scope.target.kind === "dm");
}
/** Match the server's Unicode trim/UTF-8 byte limit. Interior newline and
 * Markdown are ordinary user text; the sender never adds quoted parent text. */
export function admittedReplyText(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const budget = assessChatBody(raw);
  return budget.status === "ready" ? budget.text : null;
}

function payloadFor(scope: { orgId: number; target: { kind: "group" | "dm" } }, parentId: number, text: string): ReplyPayload | null {
  if (!positive(parentId) || admittedReplyText(text) !== text) return null;
  const body: ReplyPayload = { parent_id: parentId, body: text,
    ...(scope.target.kind === "dm" ? { org: scope.orgId } : {}) };
  // crypto.ts uses a 12-byte IV, 16-byte GCM tag, and Base64 in a JSON
  // envelope. Escaped control characters can make a short UTF-8 body much
  // longer on the wire; refuse before invoking the 32 KiB server endpoint.
  const plainBytes = encoder.encode(JSON.stringify(body)).length;
  const envelopeBytes = JSON.stringify({ iv: "", ct: "" }).length + 16 + 4 * Math.ceil((plainBytes + 16) / 3);
  return envelopeBytes <= MAX_ENVELOPE_BYTES ? body : null;
}

// Replies have a smaller encrypted request limit than ordinary message text.
export function replyBodyFitsWire(kind: "group" | "dm", orgId: number, parentId: number, text: string): boolean {
  return payloadFor({ orgId, target: { kind } }, parentId, text) !== null;
}

/** Optional parent metadata from already authorized normal chat/history rows.
 * A missing/deleted/malformed parent is not a reason to fetch another scope. */
export function replyParentId(row: unknown): number | null {
  return record(row) && positive(row.id) && positive(row.reply_to) && row.reply_to < row.id ? row.reply_to : null;
}

/** Existing encrypted cookie-authenticated mutation, fixed conversation path,
 * no copied parent body, author, attachments, or extra metadata. */
export function chatReplyRequests(scope: ChatReplyScope, fetch: EncFetch): Request {
  if (!validScope(scope)) throw new Error("Invalid reply scope");
  const pinned = { ...scope, target: { ...scope.target } };
  const path = `/api/chat-replies/${pinned.target.kind === "group" ? "groups" : "dms"}/${pinned.target.id}`;
  return (parentId, text, signal) => {
    const body = payloadFor(pinned, parentId, text);
    if (!body || signal.aborted || pinned.signal.aborted || !pinned.isCurrent()) throw new Error("Invalid or stale reply request");
    return fetch(path, { method: "POST", headers: { "x-cortex-reply-action": "1" }, body, signal });
  };
}
const uncertain = (): ReplySendResult => ({
  state: "uncertain", message: "Reply delivery was not confirmed. Refresh the original conversation before deciding whether to send again.",
});

/** One instance for one authenticated ChatSession. Only an explicit selection
 * and send can mutate. Tokens are one-shot; ambiguous outcome locks this
 * instance until the caller refreshes and creates a new sender deliberately. */
export class ChatReplySender {
  private origin: ChatReplyScope;
  private scope: ChatReplyScope;
  private request: Request;
  private selected: ReplySelection | undefined;
  private pending: AbortController | undefined;
  private disposed = false;
  private outcomeUncertain = false;
  private revision = 0;

  constructor(scope: ChatReplyScope, request: Request) {
    if (!validScope(scope)) throw new Error("Invalid reply scope");
    this.origin = scope;
    this.scope = { ...scope, target: { ...scope.target } };
    this.request = request;
    if (!this.active()) this.disposed = true;
    else scope.signal.addEventListener("abort", this.dispose, { once: true });
  }
  private active(): boolean {
    try { return !this.disposed && !this.scope.signal.aborted && this.scope.isCurrent(); }
    catch { return false; }
  }
  private sourceMatches(source: ReplySource, parentId: number): boolean {
    const s = source?.scope;
    return this.active() && s === this.origin && s.viewer === this.scope.viewer &&
      s.orgId === this.scope.orgId && s.target?.kind === this.scope.target.kind &&
      s.target?.id === this.scope.target.id && s.signal === this.scope.signal &&
      Array.isArray(source.messages) &&
      source.messages.filter((m) => m?.id === parentId).length === 1;
  }
  /** User explicitly selects a parent from currently admitted messages. */
  selectParent(parentId: number, source: ReplySource): ReplySelection | null {
    if (this.pending || this.outcomeUncertain) return null;
    this.revision++;
    this.selected = undefined;
    if (!positive(parentId) || !this.sourceMatches(source, parentId)) return null;
    this.selected = Object.freeze({ parentId });
    return this.selected;
  }
  cancel = () => {
    this.revision++;
    this.selected = undefined;
    this.pending?.abort(); // local cancel cannot undo an already committed write
  };
  dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    this.cancel();
    this.scope.signal.removeEventListener("abort", this.dispose);
  };

  async send(selection: ReplySelection, rawBody: string, source: ReplySource): Promise<ReplySendResult> {
    if (this.pending) return { state: "not-sent", reason: "busy" };
    if (!this.active() || this.outcomeUncertain || !selection || selection !== this.selected) {
      return { state: "not-sent", reason: "stale" };
    }
    const parentId = selection.parentId;
    if (!this.sourceMatches(source, parentId)) {
      this.cancel();
      return { state: "not-sent", reason: "parent-unavailable" };
    }
    const text = admittedReplyText(rawBody);
    if (!text || !payloadFor(this.scope, parentId, text)) return { state: "not-sent", reason: "invalid" };
    const revision = this.revision;
    // Consume that explicit selection before invoking the mutation. A repeated
    // click or a failed response can never automatically reuse this token.
    this.selected = undefined;
    const pending = new AbortController();
    this.pending = pending;
    const isCurrent = () => this.active() && this.revision === revision && !pending.signal.aborted;
    const ambiguous = () => { this.outcomeUncertain = true; return uncertain(); };
    let stopWaiting = () => {};
    const interrupted = new Promise<null>((resolve) => {
      stopWaiting = () => resolve(null);
      pending.signal.addEventListener("abort", stopWaiting, { once: true });
    });
    try {
      const result = await Promise.race([this.request(parentId, text, pending.signal), interrupted]);
      if (!isCurrent() || !record(result) || Object.keys(result).length !== 2 ||
          !positive(result.message_id) || result.message_id <= parentId || result.reply_to !== parentId) return ambiguous();
      return { state: "sent", message_id: result.message_id, reply_to: parentId, isCurrent };
    } catch (error) {
      if (!isCurrent()) return ambiguous();
      const code = record(error) ? error.status : undefined;
      if (code === 400 || code === 413) return { state: "not-sent", reason: "invalid" };
      if (code === 401 || code === 403) { this.dispose(); return { state: "not-sent", reason: "access-denied" }; }
      if (code === 404) return { state: "not-sent", reason: "parent-unavailable" };
      return ambiguous();
    } finally {
      pending.signal.removeEventListener("abort", stopWaiting);
      if (this.pending === pending) this.pending = undefined;
    }
  }
}
