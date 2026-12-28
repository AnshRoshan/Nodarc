// One explicit, bounded read-only lookup for an admitted search hit. Context
// rows are inert snapshots, never live ChatMessages or read-marker inputs.
export const SEARCH_CONTEXT_LIMIT = 10;
const BODY_SCALARS = 2000;
type Hit = { id: number };
type Scope = { signal: AbortSignal; isCurrent: () => boolean };
type FetchPage = (before: number, limit: number, signal: AbortSignal) => Promise<unknown>;
export type SearchContextRow = { id: number; author: string; body: string; shortened: boolean };
export type SearchContextView = {
  status: "idle" | "loading" | "ready" | "missing" | "error" | "denied" | "closed";
  hit: number | null;
  rows: readonly SearchContextRow[];
};
function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function empty(status: SearchContextView["status"], hit: number | null = null): SearchContextView {
  return { status, hit, rows: [] };
}
function contextRows(raw: unknown, hit: number): SearchContextRow[] | null {
  if (!record(raw) || !Array.isArray(raw.messages) || raw.messages.length > SEARCH_CONTEXT_LIMIT)
    throw new Error("Invalid context page");
  const rows = raw.messages.map((row): SearchContextRow => {
    if (!record(row) || !positive(row.id) || typeof row.author !== "string" || typeof row.body !== "string")
      throw new Error("Invalid context row");
    const characters = Array.from(row.body);
    return { id: row.id, author: Array.from(row.author).slice(0,160).join(""),
      body: characters.slice(0,BODY_SCALARS).join(""), shortened: characters.length > BODY_SCALARS };
  });
  if (rows.some((row, index) => row.id > hit || (index > 0 && row.id <= rows[index - 1].id)))
    throw new Error("Invalid context order");
  // If the match was deleted between search and lookup, never show neighboring
  // messages as if the original hit were still present.
  return rows[rows.length - 1]?.id === hit ? rows : null;
}

export class ChatSearchContext {
  private view = empty("idle");
  private pending: AbortController | null = null;

  private scope: Scope;
  private hits: () => readonly Hit[];
  private fetchPage: FetchPage;
  private notify: (view: SearchContextView) => void;

  constructor(scope: Scope, hits: () => readonly Hit[],
    fetchPage: FetchPage, notify: (view: SearchContextView) => void = () => {}) {
    this.scope = scope;
    this.hits = hits;
    this.fetchPage = fetchPage;
    this.notify = notify;
    if (!this.scoped()) this.view = empty("closed");
    else scope.signal.addEventListener("abort", this.dispose, { once: true });
  }

  private scoped() {
    try { return !this.scope.signal.aborted && this.scope.isCurrent(); }
    catch { return false; }
  }
  private admitted(id: number) {
    return this.scoped() && positive(id) && id < Number.MAX_SAFE_INTEGER &&
      this.hits().some(hit => hit.id === id);
  }
  get current(): SearchContextView {
    if (!this.scoped()) return empty("closed");
    if (this.view.hit != null && !this.admitted(this.view.hit)) return empty("idle");
    return { ...this.view, rows: this.view.rows.map(row => ({ ...row })) };
  }
  private publish(view: SearchContextView) {
    this.view = view;
    try { this.notify(this.current); } catch { /* consumer is not authority */ }
  }
  private cancel() {
    const pending = this.pending;
    this.pending = null;
    pending?.abort();
  }
  clear() {
    if (this.view.status === "closed" || this.view.status === "denied") return;
    this.cancel();
    this.publish(empty("idle"));
  }
  // Called on search changes, including a new submission of the same term.
  reconcile() {
    if (this.view.hit != null && !this.admitted(this.view.hit)) this.clear();
  }
  dispose = () => {
    if (this.view.status === "closed") return;
    this.cancel();
    this.scope.signal.removeEventListener("abort", this.dispose);
    this.publish(empty("closed"));
  };

  async open(hit: number): Promise<boolean> {
    if (!this.admitted(hit) || this.view.status === "closed" || this.view.status === "denied" ||
        (this.pending && this.view.hit === hit)) return false;
    this.cancel();
    const pending = new AbortController();
    this.pending = pending;
    this.publish(empty("loading", hit));
    const current = () => this.pending === pending && !pending.signal.aborted && this.admitted(hit);
    try {
      if (!current()) return false;
      // History is exclusive-before, so this bounded cursor ends at the hit.
      const value = await this.fetchPage(hit + 1, SEARCH_CONTEXT_LIMIT, pending.signal);
      if (!current()) return false;
      const rows = contextRows(value, hit);
      this.publish(rows ? { status: "ready", hit, rows } : empty("missing", hit));
      return rows !== null;
    } catch (error) {
      if (!current()) return false;
      const status = record(error) ? error.status : undefined;
      if (status === 401 || status === 403 || status === 404) {
        this.scope.signal.removeEventListener("abort", this.dispose);
        this.publish(empty("denied"));
      } else this.publish(empty("error", hit));
      return false;
    } finally {
      if (this.pending === pending) this.pending = null;
    }
  }
}
