import type { ChatMessage, ChatPoll, Reaction } from "./api";

export const LIVE_CHAT_LIMIT = 300;
export const HISTORY_PAGE_SIZE = 50;
export type ChatHistoryScope = {
  /** Authenticated viewer's local identity; never sent in a request. */
  viewer: string;
  /** Resolved organization ID, including for non-owner sessions. */
  orgId: number;
  target: { kind: "group" | "dm"; id: number };
  /** Abort at the same commit boundary as the existing ChatSession. */
  signal: AbortSignal;
  /** Check the exact current conversation incarnation, not just equal IDs. */
  isCurrent: () => boolean;
};
type PageFetcher = (before: number, limit: number, signal: AbortSignal) => Promise<unknown>;
type EncFetch = (path: string, opts: { method: "GET"; signal: AbortSignal; headers?: Record<string,string> }) => Promise<unknown>;
type Page = { messages: ChatMessage[]; has_more: boolean; next_before_id: number | null };
export type ChatHistoryView = {
  status: "waiting-for-live" | "ready" | "loading" | "error" | "unavailable" | "closed";
  /** Only this server-fenced live window can drive latest/read/typing behavior. */
  live: readonly ChatMessage[];
  /** User-loaded historical snapshots, never a source of read markers. */
  older: readonly ChatMessage[];
  /** Chronological, deduped rendering projection. */
  messages: readonly ChatMessage[];
  latestLiveId: number | null;
  canLoadOlder: boolean;
  nextBeforeId: number | null;
  change: "live" | "prepend" | "reset" | "status";
  prependedCount: number;
  /** True only when a disjoint recent window required re-anchoring. */
  windowReset: boolean;
  message?: string;
};
function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function validScope(scope: ChatHistoryScope): boolean {
  return typeof scope.viewer === "string" && scope.viewer.length > 0 &&
    positive(scope.orgId) && positive(scope.target.id) &&
    (scope.target.kind === "group" || scope.target.kind === "dm");
}

/** Read-only same-origin EPK adapter. Scope is pinned at construction, never
 * inferred from a cursor, search hit or latest message. */
export function chatHistoryRequests(scope: ChatHistoryScope, fetch: EncFetch, reactionPages = false): PageFetcher {
  if (!validScope(scope)) throw new Error("Invalid conversation history scope");
  const { orgId, target: { kind, id } } = scope;
  const base = `/api/chat-history/${kind === "group" ? "groups" : "dms"}/${id}`;
  return (before, limit, signal) => {
    if (!positive(before) || !positive(limit) || limit > 100) throw new Error("Invalid history page");
    return fetch(`${base}?limit=${limit}&before_id=${before}${kind === "dm" ? `&org=${orgId}` : ""}`, { method: "GET", signal, ...(reactionPages ? { headers: { "X-Cortex-Reaction-Pages": "1" } } : {}) });
  };
}

function parseMessage(value: unknown, kind: "group" | "dm", pagedReactions: boolean): ChatMessage {
  if (!record(value) || !positive(value.id) || typeof value.body !== "string" ||
      typeof value.author !== "string" || typeof value.email !== "string" ||
      !nonnegative(value.created_at) || (value.edited_at != null && !nonnegative(value.edited_at)) ||
      !Array.isArray(value.reactions)) throw new Error("Invalid history message");
  const reactions: Reaction[] = value.reactions.map((r) => {
    if (!record(r) || typeof r.emoji !== "string" || !positive(r.count) || typeof r.mine !== "boolean") {
      throw new Error("Invalid history reaction");
    }
    return { emoji: r.emoji, count: r.count, mine: r.mine };
  });
  const reactionMetadata: Pick<ChatMessage, "reaction_overflow" | "reaction_next_offset"> = {};
  if (value.reaction_overflow !== undefined || pagedReactions) {
    if (!nonnegative(value.reaction_overflow)) throw new Error("Invalid reaction overflow count");
    reactionMetadata.reaction_overflow = value.reaction_overflow;
  }
  if (value.reaction_next_offset !== undefined || pagedReactions) {
    if (value.reaction_next_offset != null && !positive(value.reaction_next_offset))
      throw new Error("Invalid reaction continuation");
    // The bounded history serializer omits a terminal null cursor. Restore
    // that explicit marker so legacy full reads aren't mistaken for paging.
    reactionMetadata.reaction_next_offset = (value.reaction_next_offset ?? null) as number | null;
  }
  let poll: ChatPoll | undefined;
  if (value.poll !== undefined) {
    const raw = value.poll;
    if (kind !== "group" || !record(raw) || !Array.isArray(raw.options) ||
        raw.options.length < 2 || raw.options.length > 6) throw new Error("Invalid history poll");
    const options = raw.options.map((o, i) => {
      if (!record(o) || o.position !== i + 1 || typeof o.label !== "string" || !nonnegative(o.votes)) {
        throw new Error("Invalid history poll option");
      }
      return { position: i + 1, label: o.label, votes: o.votes };
    });
    if (raw.my_choice !== null && !options.some((o) => o.position === raw.my_choice)) throw new Error("Invalid history poll choice");
    poll = { options, my_choice: raw.my_choice as number | null };
  }
  return { id: value.id, body: value.body, author: value.author, email: value.email,
    created_at: value.created_at, edited_at: value.edited_at as number | null | undefined,
    reactions, ...reactionMetadata, ...(positive(value.reply_to) && value.reply_to < value.id ? { reply_to: value.reply_to } : {}),
    ...(poll ? { poll } : {}) };
}
function parsePage(value: unknown, kind: "group" | "dm", before: number, limit: number): Page {
  if (!record(value) || !Array.isArray(value.messages) || value.messages.length > limit ||
      typeof value.has_more !== "boolean") throw new Error("Invalid history page");
  const messages = value.messages.map((m) => parseMessage(m, kind, value.reaction_limit === 32));
  if (messages.some((m, i) => m.id >= before || (i > 0 && m.id <= messages[i - 1].id))) throw new Error("Unordered history page");
  if (value.has_more ? messages.length !== limit || value.next_before_id !== messages[0].id : value.next_before_id !== null) {
    throw new Error("Invalid history cursor");
  }
  return { messages, has_more: value.has_more, next_before_id: value.next_before_id as number | null };
}
function closedView(status: "closed" | "unavailable"): ChatHistoryView {
  return { status, live: [], older: [], messages: [], latestLiveId: null, canLoadOlder: false,
    nextBeforeId: null, change: "reset", prependedCount: 0, windowReset: false,
    ...(status === "unavailable" ? { message: "Conversation history is no longer accessible." } : {}) };
}

/** One controller per keyed ChatSession. The caller's existing read fence
 * remains authoritative for the live window. No polling, automatic prefetch,
 * persistence, read-marker or message mutations are performed here. */
export class ChatHistoryPagination {
  private scope: ChatHistoryScope;
  private fetchPage: PageFetcher;
  private notify: (view: ChatHistoryView) => void;
  private live: ChatMessage[] = [];
  private older = new Map<number, ChatMessage>();
  private cursor: number | null | undefined;
  private engaged = false;
  private fullLive = false;
  private pending: AbortController | undefined;
  private status: ChatHistoryView["status"] = "waiting-for-live";
  private change: ChatHistoryView["change"] = "status";
  private prependedCount = 0;
  private windowReset = false;
  private message: string | undefined;

  constructor(scope: ChatHistoryScope, fetchPage: PageFetcher, notify: (view: ChatHistoryView) => void = () => {}) {
    if (!validScope(scope)) throw new Error("Invalid conversation history scope");
    this.scope = { ...scope, target: { ...scope.target } };
    this.fetchPage = fetchPage;
    this.notify = notify;
    if (!this.scoped()) this.status = "closed";
    else scope.signal.addEventListener("abort", this.dispose, { once: true });
  }

  private scoped(): boolean {
    try { return !this.scope.signal.aborted && this.scope.isCurrent(); }
    catch { return false; }
  }
  private active(): boolean {
    return this.status !== "closed" && this.status !== "unavailable" && this.scoped();
  }
  private before(): number | null {
    if (!this.fullLive || this.live.length === 0) return null;
    return this.cursor === undefined ? this.live[0].id : this.cursor;
  }
  get current(): ChatHistoryView {
    if (!this.scoped() || this.status === "closed") return closedView("closed");
    if (this.status === "unavailable") return closedView("unavailable");
    const older = Array.from(this.older.values()).sort((a, b) => a.id - b.id);
    const live = this.live.slice();
    const before = this.before();
    return { status: this.status, live, older, messages: [...older, ...live],
      latestLiveId: live.length ? live[live.length - 1].id : null,
      canLoadOlder: before !== null && !this.pending, nextBeforeId: before,
      change: this.change, prependedCount: this.prependedCount,
      windowReset: this.windowReset, ...(this.message ? { message: this.message } : {}) };
  }
  private publish(change: ChatHistoryView["change"], prepend = 0) {
    this.change = change;
    this.prependedCount = prepend;
    try { this.notify(this.current); } catch { /* consumers are not authority */ }
  }
  private abortPage() {
    const pending = this.pending;
    this.pending = undefined;
    pending?.abort();
  }
  private resetPages() {
    this.abortPage();
    this.older.clear();
    this.cursor = undefined;
    this.engaged = false;
    this.message = undefined;
  }
  private clearTerminal(status: "closed" | "unavailable") {
    this.resetPages();
    this.live = [];
    this.fullLive = false;
    this.status = status;
    this.windowReset = false;
    this.scope.signal.removeEventListener("abort", this.dispose);
    this.publish("reset");
  }
  dispose = () => { if (this.status !== "closed") this.clearTerminal("closed"); };

  /** Call only with a successfully accepted existing live ChatReadFence
   * snapshot (never raw/failed/typing or history responses). ID order is
   * authoritative; timestamps may tie or move backwards. */
  replaceLive(messages: readonly ChatMessage[]): void {
    if (!this.active()) { if (!this.scoped()) this.dispose(); return; }
    if (messages.length > LIVE_CHAT_LIMIT ||
        messages.some((m, i) => !positive(m.id) || (i > 0 && m.id <= messages[i - 1].id))) {
      throw new Error("Invalid live conversation window");
    }
    const previous = this.live;
    const next = messages.slice();
    this.live = next;
    this.fullLive = next.length === LIVE_CHAT_LIMIT;
    if (!this.fullLive) {
      // The successful live query represents all current messages. Never
      // resurrect old snapshots after a clear or large deletion.
      const hadHistory = this.engaged;
      this.resetPages();
      this.windowReset = false;
      this.status = "ready";
      this.publish(hadHistory ? "reset" : "live");
      return;
    }
    const floor = next[0].id;
    if (this.engaged && previous.length > 0) {
      const nextIds = new Set(next.map((m) => m.id));
      if (!previous.some((m) => nextIds.has(m.id))) {
        // A disconnected/cleared/replaced recent window can leave an unknown
        // gap. Discard pages and re-anchor instead of falsely showing a
        // contiguous timeline.
        this.resetPages();
        this.windowReset = true;
        this.status = "ready";
        this.publish("reset");
        return;
      }
      // The recent window rotated under a history reader. Preserve only
      // previously seen rows that aged out, as historical snapshots. Rows in
      // the *new* authoritative ID range are replaced, including deletions.
      for (const message of previous) if (message.id < floor) this.older.set(message.id, message);
      this.older.forEach((_message, id) => { if (id >= floor) this.older.delete(id); });
      if (typeof this.cursor === "number") this.cursor = Math.min(this.cursor, floor);
    }
    if (!this.pending && this.status !== "error") this.status = "ready";
    this.publish("live");
  }

  /** Explicit click only. Cursor is an exclusive bound and remains valid even
   * if that message was deleted. Each request is fenced by an unrepeatable
   * abort-controller identity; late responses cannot reappear after reset. */
  async loadOlder(): Promise<boolean> {
    if (!this.active()) { if (!this.scoped()) this.dispose(); return false; }
    const before = this.before();
    if (before === null || this.pending || this.status === "waiting-for-live") return false;
    const pending = new AbortController();
    this.pending = pending;
    this.engaged = true;
    this.cursor = before;
    this.status = "loading";
    this.message = undefined;
    this.windowReset = false;
    this.publish("status");

    const current = () => this.active() && this.pending === pending && !pending.signal.aborted;
    try {
      if (!current()) return false;
      const result = await this.fetchPage(before, HISTORY_PAGE_SIZE, pending.signal);
      if (!current()) { if (!this.scoped()) this.dispose(); return false; }
      const page = parsePage(result, this.scope.target.kind, before, HISTORY_PAGE_SIZE);
      const floor = this.live[0]?.id;
      if (!floor || !this.fullLive) return false;
      let added = 0;
      for (const row of page.messages) {
        if (row.id >= floor) continue; // the latest live window wins
        if (!this.older.has(row.id)) added++;
        this.older.set(row.id, row);
      }
      this.cursor = page.next_before_id === null ? null : Math.min(page.next_before_id, floor);
      this.pending = undefined;
      this.status = "ready";
      this.publish("prepend", added);
      return true;
    } catch (error) {
      if (!current()) { if (!this.scoped()) this.dispose(); return false; }
      this.pending = undefined;
      const code = record(error) ? error.status : undefined;
      if (code === 401 || code === 403 || code === 404) this.clearTerminal("unavailable");
      else {
        this.status = "error";
        this.message = "Older messages could not be loaded. Try again.";
        this.publish("status");
      }
      return false;
    }
  }

  /** Successful local edit/reaction/poll vote on an older message: drop old
   * snapshots before loading history again, rather than falsely updating
   * historical aggregates or letting a pre-mutation page overwrite them. */
  resetOlder(): void {
    if (!this.active()) return;
    this.resetPages();
    this.status = this.status === "waiting-for-live" ? "waiting-for-live" : "ready";
    this.windowReset = false;
    this.publish("reset");
  }

  /** Successful local deletion: keep the numeric cursor, erase the message
   * from both projections and invalidate any page already in flight. */
  removeConfirmedMessage(id: number): void {
    if (!this.active() || !positive(id)) return;
    this.abortPage();
    this.older.delete(id);
    this.live = this.live.filter((m) => m.id !== id);
    this.status = "ready";
    this.message = undefined;
    this.publish("reset");
  }

  /** Successful clear: caller must also invalidate its existing live read
   * fence, so an already started latest read cannot recreate these rows. */
  clearConfirmed(): void {
    if (!this.active()) return;
    this.resetPages();
    this.live = [];
    this.fullLive = false;
    this.status = "ready";
    this.windowReset = false;
    this.publish("reset");
  }
}
