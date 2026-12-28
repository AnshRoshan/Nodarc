// A separate, explicit read-only search lifecycle. Results are text excerpts,
// not ChatMessages; never feed them to live chat/read markers or Markdown.
export const CHAT_SEARCH_PAGE_SIZE = 20;
const SCAN_LIMIT = 300;
const MAX_QUERY_SCALARS = 128;
type Target = { kind: "group" | "dm"; id: number };
export type ChatSearchScope = {
  viewer: string;
  orgId: number;
  target: Target;
  signal: AbortSignal;
  /** Must identify the same live conversation incarnation, not just equal IDs. */
  isCurrent: () => boolean;
};
export type ChatSearchHit = {
  id: number;
  author: string;
  created_at: number;
  edited_at: number | null;
  excerpt: string;
  excerpt_before: boolean;
  excerpt_after: boolean;
};
type SearchPage = { results: ChatSearchHit[]; searched_messages: number; has_more: boolean; next_before_id: number | null };
export type ChatSearchView = {
  status: "idle" | "loading" | "ready" | "invalid" | "error" | "unavailable" | "closed";
  query: string | null;
  results: readonly ChatSearchHit[];
  /** Candidates scanned across admitted pages; not a conversation/result total. */
  searchedMessages: number;
  hasMore: boolean;
  nextBeforeId: number | null;
  canContinue: boolean;
  message?: string;
};
type SearchRequest = (query: string, before: number | null, limit: number, signal: AbortSignal) => Promise<unknown>;
type EncFetch = (path: string, opts: {
  method: "POST"; headers: Record<string, string>; body: unknown; signal: AbortSignal;
}) => Promise<unknown>;

function positive(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}
function nonnegative(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
function record(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function validScope(s: ChatSearchScope): boolean {
  return typeof s.viewer === "string" && s.viewer.length > 0 && positive(s.orgId) &&
    positive(s.target.id) && (s.target.kind === "group" || s.target.kind === "dm");
}

/** Match server literal term admission: check controls BEFORE trimming; count
 * Unicode scalars rather than UTF-16 code units. Do not lowercase, normalize,
 * expand wildcards, or send an unpaired surrogate. */
export function admittedSearchTerm(raw: string): string | null {
  if (typeof raw !== "string" || /[\x00-\x1f\x7f-\x9f]/.test(raw)) return null;
  // Rust char::is_whitespace (remaining non-control Unicode whitespace).
  const query = raw.replace(/^[\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g, "");
  const chars = Array.from(query);
  if (!chars.length || chars.length > MAX_QUERY_SCALARS ||
      chars.some((c) => c.length === 1 && /[\ud800-\udfff]/.test(c))) return null;
  return query;
}

/** POST is the existing read-only encrypted search protocol. The literal term
 * is exclusively in the encrypted body, not a URL or request label. */
export function chatSearchRequests(scope: ChatSearchScope, fetch: EncFetch): SearchRequest {
  if (!validScope(scope)) throw new Error("Invalid search scope");
  const { orgId, target: { kind, id } } = scope;
  const path = `/api/chat-search/${kind === "group" ? "groups" : "dms"}/${id}`;
  return (query, before, limit, signal) => {
    if (admittedSearchTerm(query) !== query || (before !== null && !positive(before)) ||
        !positive(limit) || limit > 50) throw new Error("Invalid search request");
    return fetch(path, { method: "POST", headers: { "x-cortex-chat-search": "1" },
      body: { query, limit, ...(before === null ? {} : { before_id: before }), ...(kind === "dm" ? { org: orgId } : {}) },
      signal });
  };
}
function parsePage(value: unknown, before: number | null): SearchPage {
  if (!record(value) || !Array.isArray(value.results) || value.results.length > CHAT_SEARCH_PAGE_SIZE ||
      !nonnegative(value.searched_messages) || value.searched_messages > SCAN_LIMIT ||
      value.results.length > value.searched_messages || typeof value.has_more !== "boolean") throw new Error("Invalid search page");
  const results = value.results.map((v): ChatSearchHit => {
    if (!record(v) || !positive(v.id) ||
        typeof v.author !== "string" || Array.from(v.author).length > 160 ||
        !nonnegative(v.created_at) || (v.edited_at !== null && !nonnegative(v.edited_at)) ||
        typeof v.excerpt !== "string" || !v.excerpt || Array.from(v.excerpt).length > 512 ||
        typeof v.excerpt_before !== "boolean" || typeof v.excerpt_after !== "boolean") throw new Error("Invalid search result");
    return { id: v.id, author: v.author, created_at: v.created_at, edited_at: v.edited_at,
      excerpt: v.excerpt, excerpt_before: v.excerpt_before, excerpt_after: v.excerpt_after };
  });
  if (results.some((r, i) => (before !== null && r.id >= before) || (i > 0 && r.id >= results[i - 1].id))) throw new Error("Invalid result order");
  if (value.has_more) {
    const cursor = value.next_before_id;
    // The last examined candidate may be older than the last *hit*, or
    // there may be no hits at all. Work itself stops at scan or hit cap.
    if (!positive(cursor) || (before !== null && cursor >= before) ||
        (results.length > 0 && cursor > results[results.length - 1].id) ||
        (value.searched_messages !== SCAN_LIMIT && results.length !== CHAT_SEARCH_PAGE_SIZE)) {
      throw new Error("Invalid search cursor");
    }
  } else if (value.next_before_id !== null) throw new Error("Invalid terminal cursor");
  return { results, searched_messages: value.searched_messages, has_more: value.has_more,
    next_before_id: value.next_before_id as number | null };
}
function emptyView(status: ChatSearchView["status"], message?: string): ChatSearchView {
  return { status, query: null, results: [], searchedMessages: 0, hasMore: false,
    nextBeforeId: null, canContinue: false, ...(message ? { message } : {}) };
}

/** One controller per authenticated conversation. No requests until submit,
 * no automatic query on keystroke, no storage, and no relation to live chat. */
export class ChatSearchController {
  private scope: ChatSearchScope;
  private request: SearchRequest;
  private notify: (state: ChatSearchView) => void;
  private view = emptyView("idle");
  private pending: AbortController | undefined;

  constructor(scope: ChatSearchScope, request: SearchRequest, notify: (state: ChatSearchView) => void = () => {}) {
    if (!validScope(scope)) throw new Error("Invalid search scope");
    this.scope = { ...scope, target: { ...scope.target } };
    this.request = request;
    this.notify = notify;
    if (!this.scoped()) this.view = emptyView("closed");
    else scope.signal.addEventListener("abort", this.dispose, { once: true });
  }
  private scoped(): boolean {
    try { return !this.scope.signal.aborted && this.scope.isCurrent(); } catch { return false; }
  }
  private active(): boolean {
    return this.scoped() && this.view.status !== "closed" && this.view.status !== "unavailable";
  }
  get current(): ChatSearchView {
    if (!this.scoped()) return emptyView("closed");
    // Results are immutable snapshots; return copies of the plain result rows.
    return { ...this.view, results: this.view.results.map((r) => ({ ...r })),
      canContinue: this.view.hasMore && !this.pending };
  }
  private publish(view: ChatSearchView) {
    this.view = view;
    try { this.notify(this.current); } catch { /* observer isn't authority */ }
  }
  private abortPage() {
    const pending = this.pending;
    this.pending = undefined;
    pending?.abort();
  }
  dispose = () => {
    if (this.view.status === "closed") return;
    this.abortPage();
    this.scope.signal.removeEventListener("abort", this.dispose);
    this.publish(emptyView("closed"));
  };
  /** Explicitly clear/cancel (also after a confirmed chat mutation invalidates
   * the snippets). Caller controls the draft query separately. */
  clear(): void {
    if (!this.active()) { if (!this.scoped()) this.dispose(); return; }
    this.abortPage();
    this.publish(emptyView("idle"));
  }
  /** Explicitly submit/re-run against newest candidate window. Even the same
   * term is a new search incarnation and must fence previous responses. */
  submit(raw: string): Promise<boolean> {
    if (!this.active()) { if (!this.scoped()) this.dispose(); return Promise.resolve(false); }
    this.abortPage();
    const query = admittedSearchTerm(raw);
    if (query === null) {
      this.publish(emptyView("invalid", "Enter 1–128 characters without control characters."));
      return Promise.resolve(false);
    }
    this.view = { ...emptyView("idle"), query };
    return this.load(null);
  }
  /** Explicitly search older CANDIDATES, even after a page with zero hits.
   * Retain the term and numeric bound; never derive cursor from a hit ID. */
  continueOlder(): Promise<boolean> {
    if (!this.active()) { if (!this.scoped()) this.dispose(); return Promise.resolve(false); }
    if (this.pending || !this.view.query || !this.view.hasMore || this.view.nextBeforeId === null) return Promise.resolve(false);
    return this.load(this.view.nextBeforeId);
  }
  private async load(before: number | null): Promise<boolean> {
    const query = this.view.query;
    if (query === null) return false;
    const previous = this.view;
    const pending = new AbortController();
    this.pending = pending;
    this.publish({ ...previous, status: "loading", canContinue: false, message: undefined });
    const current = () => this.active() && this.pending === pending && !pending.signal.aborted;
    try {
      if (!current()) return false;
      const raw = await this.request(query, before, CHAT_SEARCH_PAGE_SIZE, pending.signal);
      if (!current()) { if (!this.scoped()) this.dispose(); return false; }
      const page = parsePage(raw, before);
      const last = previous.results[previous.results.length - 1]?.id;
      if (last !== undefined && page.results.some((r) => r.id >= last)) throw new Error("Overlapping search results");
      const searched = previous.searchedMessages + page.searched_messages;
      if (!Number.isSafeInteger(searched)) throw new Error("Search count too large");
      const results = [...previous.results, ...page.results];
      this.pending = undefined;
      this.publish({ status: "ready", query, results, searchedMessages: searched, hasMore: page.has_more,
        nextBeforeId: page.next_before_id, canContinue: page.has_more,
        ...(results.length === 0 ? { message: page.has_more ?
          "No matches in the scanned messages yet. Older messages may still contain matches." :
          "No matches in the searched messages." } : {}) });
      return true;
    } catch (error) {
      if (!current()) { if (!this.scoped()) this.dispose(); return false; }
      this.pending = undefined;
      const code = record(error) ? error.status : undefined;
      if (code === 401 || code === 403 || code === 404) {
        this.scope.signal.removeEventListener("abort", this.dispose);
        this.publish(emptyView("unavailable", "Conversation search is no longer accessible."));
      } else this.publish({ ...previous, status: "error", message: before === null ?
        "Search could not be completed. Try submitting again." :
        "Older messages could not be searched. Try again." });
      return false;
    }
  }
}
