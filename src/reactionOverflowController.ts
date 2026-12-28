import type { Reaction } from "./api";

export const REACTION_PAGE_SIZE = 32;
export const REACTION_PAGE_HEADERS = { "X-Cortex-Reaction-Pages": "1" } as const;
export type ReactionSnapshot = {
  reactions?: readonly Reaction[];
  reaction_overflow?: number;
  reaction_next_offset?: number | null;
};
export type ReactionScope = {
  viewer: string;
  orgId: number;
  target: { kind: "group" | "dm"; id: number };
  messageId: number;
  signal: AbortSignal;
  isCurrent: () => boolean;
};
export type ReactionPageFetcher = (scope: ReactionScope, offset: number, signal: AbortSignal) => Promise<unknown>;
export type ReactionOverflowView = {
  status: "ready" | "loading" | "stale" | "error" | "unavailable" | "closed";
  reactions: Reaction[];
  remaining: number;
  nextOffset: number | null;
  paged: boolean;
};
type Slice = Pick<ReactionOverflowView, "reactions" | "remaining" | "nextOffset" | "paged">;
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const positive = (value: unknown): value is number => integer(value) && value > 0;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const utf8 = new TextEncoder();

export function reactionScopeKey(scope: ReactionScope): string {
  return JSON.stringify([scope.viewer, scope.orgId, scope.target.kind, scope.target.id, scope.messageId]);
}
/** Detect a backend paging marker, including the null terminal cursor.
 * Legacy live responses expose an excess count but contain the entire list.
 * An inconsistent truncated response is treated as stale, not as complete. */
export function usesReactionPages(snapshot: ReactionSnapshot): boolean {
  return snapshot.reaction_next_offset !== undefined ||
    ((snapshot.reaction_overflow ?? 0) > 0 && (snapshot.reactions?.length ?? 0) <= REACTION_PAGE_SIZE);
}
export function sameReactionSnapshot(a: ReactionSnapshot, b: ReactionSnapshot): boolean {
  const x = a.reactions ?? [], y = b.reactions ?? [];
  return a.reaction_overflow === b.reaction_overflow && a.reaction_next_offset === b.reaction_next_offset &&
    x.length === y.length && x.every((r, i) => r.emoji === y[i].emoji && r.count === y[i].count && r.mine === y[i].mine);
}
function active(scope: ReactionScope): boolean {
  try { return !scope.signal.aborted && scope.isCurrent(); } catch { return false; }
}
function compareBinary(a: string, b: string): number {
  const x = utf8.encode(a), y = utf8.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}
function tallies(raw: unknown): Reaction[] {
  if (!Array.isArray(raw)) throw new Error("Invalid reaction list");
  const seen = new Set<string>();
  return raw.map(value => {
    if (!record(value) || typeof value.emoji !== "string" || !positive(value.count) ||
        typeof value.mine !== "boolean" || seen.has(value.emoji)) throw new Error("Invalid reaction tally");
    seen.add(value.emoji);
    return { emoji: value.emoji, count: value.count, mine: value.mine };
  });
}
function page(raw: unknown, offset: number): Slice {
  if (!record(raw)) throw new Error("Invalid reaction page");
  const reactions = tallies(raw.reactions);
  const remaining = raw.reaction_overflow, cursor = raw.reaction_next_offset;
  if (reactions.length > REACTION_PAGE_SIZE ||
      reactions.some((r, i) => i > 0 && compareBinary(reactions[i - 1].emoji, r.emoji) >= 0) ||
      !integer(remaining) || !integer(offset + reactions.length + remaining) ||
      (remaining > 0
        ? reactions.length !== REACTION_PAGE_SIZE || cursor !== offset + reactions.length
        : cursor !== null && cursor !== undefined)) throw new Error("Invalid reaction continuation");
  return { reactions, remaining, nextOffset: remaining > 0 ? cursor as number : null, paged: true };
}
function first(snapshot: ReactionSnapshot, requestedPaging: boolean): {slice: Slice; stale: boolean} {
  const reactions = tallies(snapshot.reactions ?? []);
  const legacy = { reactions, remaining: 0, nextOffset: null, paged: false };
  // Old live responses report excess count but still contain every value.
  // Never truncate a full legacy response or read a new endpoint on its behalf.
  if (!requestedPaging || reactions.length > REACTION_PAGE_SIZE || snapshot.reaction_overflow === undefined)
    return { slice: legacy, stale: false };
  try {
    return { slice: page({ ...snapshot, reactions }, 0), stale: false };
  } catch {
    return { slice: { reactions, remaining: 0, nextOffset: null, paged: true }, stale: true };
  }
}
const empty = (status: ReactionOverflowView["status"]): ReactionOverflowView =>
  ({ status, reactions: [], remaining: 0, nextOffset: null, paged: false });

/** One ephemeral instance per exact message/conversation. No automatic tail
 * reads, prefetch, cross-message caching, persistence, or mutation. */
export class ReactionOverflowController {
  private scope: ReactionScope;
  private fetchPage: ReactionPageFetcher;
  private notify: (view: ReactionOverflowView) => void;
  private initialHash = "";
  private base: Slice = empty("ready");
  private data: Slice = empty("ready");
  private status: ReactionOverflowView["status"] = "ready";
  private pending: AbortController | null = null;
  private ended = false;

  constructor(
    scope: ReactionScope,
    snapshot: ReactionSnapshot,
    requestedPaging: boolean,
    fetchPage: ReactionPageFetcher,
    notify: (view: ReactionOverflowView) => void = () => {},
  ) {
    if (!scope.viewer || !positive(scope.orgId) || !positive(scope.target.id) || !positive(scope.messageId))
      throw new Error("Invalid reaction scope");
    this.scope = { ...scope, target: { ...scope.target } };
    this.fetchPage = fetchPage;
    this.notify = notify;
    if (active(this.scope)) {
      this.scope.signal.addEventListener("abort", this.close, { once: true });
      this.acceptInitial(snapshot, requestedPaging);
    } else this.ended = true;
  }

  private currentScope(): boolean { return !this.ended && active(this.scope); }
  get view(): ReactionOverflowView {
    if (!this.currentScope()) return empty("closed");
    if (this.status === "unavailable") return empty("unavailable");
    return { ...this.data, reactions: this.data.reactions.map(r => ({ ...r })), status: this.status };
  }
  private emit() { this.notify(this.view); }
  private cancel() {
    this.pending?.abort();
    this.pending = null;
  }
  acceptInitial(snapshot: ReactionSnapshot, requestedPaging: boolean) {
    if (!this.currentScope() || this.status === "unavailable") return;
    let parsed: ReturnType<typeof first>;
    try { parsed = first(snapshot, requestedPaging); } catch {
      this.cancel();
      // A later identical-to-last-good prefix is a new valid recovery, not
      // an unchanged poll: the invalid response just discarded that state.
      this.initialHash = "";
      this.base = { ...empty("stale"), paged: requestedPaging };
      this.data = this.base;
      this.status = requestedPaging ? "stale" : "error";
      this.emit();
      return;
    }
    const hash = JSON.stringify(parsed);
    if (hash === this.initialHash) return;
    this.cancel();
    this.initialHash = hash;
    this.base = parsed.slice;
    this.data = parsed.slice;
    this.status = parsed.stale ? "stale" : "ready";
    this.emit();
  }
  private stale() {
    this.cancel();
    this.data = this.base;
    this.status = "stale";
    this.emit();
  }

  /** Call before a deliberate toggle. The unchanged prefix may mask changed
   * hidden values, so never append an earlier in-flight page after a mutation. */
  invalidateAfterMutation() {
    if (!this.currentScope() || this.status === "unavailable" || !this.data.paged) return;
    this.stale();
  }
  async loadMore(): Promise<void> {
    if (!this.currentScope() || this.pending || !this.data.paged ||
        this.data.nextOffset === null || (this.status !== "ready" && this.status !== "error")) return;
    await this.fetchAt(this.data.nextOffset);
  }
  async refresh(): Promise<void> {
    if (!this.currentScope() || this.status === "unavailable" || !this.data.paged) return;
    this.cancel();
    await this.fetchAt(0);
  }
  private async fetchAt(offset: number): Promise<void> {
    const request = new AbortController();
    this.pending = request;
    this.status = "loading";
    this.emit();
    try {
      const raw = await this.fetchPage(this.scope, offset, request.signal);
      if (this.pending !== request || request.signal.aborted || !this.currentScope()) return;
      let result: Slice;
      try { result = page(raw, offset); } catch {
        this.stale();
        return;
      }
      if (offset === 0) {
        this.base = result;
        this.data = result;
      } else {
        // Ordinal cursors are deterministic only for an unchanged set. If any
        // detectable drift or overlap occurs, discard tail data and require a
        // deliberate refresh instead of pretending it completed the old set.
        const last = this.data.reactions.at(-1);
        if (!last || offset !== this.data.reactions.length || result.reactions.length === 0 ||
            result.reactions.length + result.remaining !== this.data.remaining ||
            compareBinary(last.emoji, result.reactions[0].emoji) >= 0) {
          this.stale();
          return;
        }
        this.data = { ...result, reactions: [...this.data.reactions, ...result.reactions] };
      }
      this.status = "ready";
    } catch (error) {
      if (this.pending !== request || request.signal.aborted || !this.currentScope()) return;
      const code = record(error) ? error.status : undefined;
      if (code === 401 || code === 403 || code === 404) {
        this.base = empty("unavailable");
        this.data = empty("unavailable");
        this.initialHash = "";
        this.status = "unavailable";
      } else {
        // A failed prefix refresh cannot justify retrying an old tail cursor.
        this.status = offset === 0 ? "stale" : "error";
      }
    } finally {
      if (this.pending === request) {
        this.pending = null;
        this.emit();
      }
    }
  }
  private close = () => {
    this.dispose();
    this.emit();
  };
  dispose() {
    if (this.ended) return;
    this.ended = true;
    this.cancel();
    this.scope.signal.removeEventListener("abort", this.close);
    this.base = empty("closed");
    this.data = empty("closed");
    this.initialHash = "";
  }
}
