// Workspace-session memory only. Never save an attachment, reply target,
// existing message edit, file object, or auth token in this store.
export const MAX_CHAT_DRAFTS = 16;
export const MAX_CHAT_DRAFT_BYTES = 8_000;
export type DraftTarget = { kind: "group" | "dm"; id: number };
export type DraftScope = { viewer: string; orgId: number; target: DraftTarget };
export type DraftContext = { viewer: string; orgId: number; account: string };
// Navigation can ask only about an already displayed target in its exact
// admitted account context. No entries, draft bodies or global counts escape.
export type DraftPresence = {
  has(context: DraftContext | null, target: DraftTarget): boolean;
  subscribe(listener: () => void): () => void;
};
export type DraftRetention = "saved" | "empty" | "too-large" | "capacity" | "inactive";
export type ChatDraftLease = {
  read(): string;
  save(text: string): DraftRetention;
  clear(): void;
  close(): void;
};
const validId = (v: number) => Number.isSafeInteger(v) && v > 0;
const key = (target: DraftTarget) => `${target.kind}:${target.id}`;
const bytes = new TextEncoder();

/** One bank per authenticated workspace shell, not a module-global singleton.
 * A lease is granted only by an accepted fresh conversation read. Closing a
 * normal visit keeps the plain text; losing access invalidates the lease and
 * erases the corresponding data. Capacity refuses new drafts instead of
 * silently evicting another conversation's text. */
export class ChatDraftBank {
  private context: DraftContext | null = null;
  private allowed: (target: DraftTarget) => boolean = () => false;
  private entries = new Map<string, { target: DraftTarget; text: string }>();
  private visit: { id: string; target: DraftTarget; token: symbol; onRevoked: () => void } | null = null;
  private presenceListeners = new Set<() => void>();

  readonly presence: DraftPresence = {
    has: (context, target) => {
      const current = this.context;
      return !!current && !!context && current.viewer === context.viewer &&
        current.orgId === context.orgId && current.account === context.account &&
        this.permitted(target) && this.entries.has(key(target));
    },
    subscribe: listener => {
      this.presenceListeners.add(listener);
      return () => { this.presenceListeners.delete(listener); };
    },
  };

  private publishPresence() {
    // Observers receive only an invalidation signal, and can query a boolean
    // for their own admitted row. Edits to already-retained text do not notify.
    Array.from(this.presenceListeners).forEach(listener => {
      if (this.presenceListeners.has(listener)) {
        try { listener(); } catch { /* UI observation cannot break draft retention */ }
      }
    });
  }

  private deleteEntry(id: string) {
    if (this.entries.delete(id)) this.publishPresence();
  }

  reconcile(context: DraftContext | null, allowed: (target: DraftTarget) => boolean) {
    const old = this.context;
    const same = old && context && old.viewer === context.viewer &&
      old.orgId === context.orgId && old.account === context.account;
    if (!same) this.purge();
    this.context = context && context.viewer && context.account && validId(context.orgId)
      ? { ...context } : null;
    this.allowed = this.context ? allowed : () => false;
    const before = this.entries.size;
    this.entries.forEach((row, id) => { if (!this.permitted(row.target)) this.entries.delete(id); });
    try {
      if (this.visit && !this.permitted(this.visit.target)) this.invalidateVisit();
    } finally {
      if (this.entries.size !== before) this.publishPresence();
    }
  }

  private permitted(target: DraftTarget): boolean {
    try { return !!this.context && validId(target.id) && this.allowed(target); }
    catch { return false; }
  }

  private invalidateVisit() {
    const old = this.visit;
    this.visit = null;
    old?.onRevoked();
  }

  /** Call on known conversation access loss, including auth-denied reads.
   * The caller must obtain a fresh admitted read to create a new lease. */
  purge(): void {
    const hadDrafts = this.entries.size > 0;
    this.entries.clear();
    try { this.invalidateVisit(); }
    finally { if (hadDrafts) this.publishPresence(); }
  }

  /** Shell unmount is not an access-loss UI event. */
  dispose(): void {
    const hadDrafts = this.entries.size > 0;
    this.entries.clear();
    this.visit = null;
    this.context = null;
    this.allowed = () => false;
    if (hadDrafts) this.publishPresence();
    this.presenceListeners.clear();
  }

  revoke(target: DraftTarget) {
    const removed = this.entries.delete(key(target));
    try {
      if (this.visit?.id === key(target)) this.invalidateVisit();
    } finally {
      if (removed) this.publishPresence();
    }
  }

  open(scope: DraftScope, onRevoked: () => void = () => {}): ChatDraftLease | null {
    const context = this.context;
    if (!context || context.viewer !== scope.viewer || context.orgId !== scope.orgId ||
        !this.permitted(scope.target)) return null;
    const target = { ...scope.target };
    const id = key(target);
    const token = Symbol();
    // The shell has one chat pane. Any new admitted visit invalidates the
    // preceding lease, including a rapid A→B→A before cleanup reaches A.
    this.visit = { id, target, token, onRevoked };
    const current = () => this.visit?.token === token && this.permitted(target);
    return {
      read: () => current() ? this.entries.get(id)?.text ?? "" : "",
      save: text => {
        if (!current()) return "inactive";
        if (text === "") {
          this.deleteEntry(id);
          return "empty";
        }
        if (text.length > MAX_CHAT_DRAFT_BYTES || bytes.encode(text).length > MAX_CHAT_DRAFT_BYTES) {
          // Never resurrect a shorter outdated version of the visible text.
          this.deleteEntry(id);
          return "too-large";
        }
        const added = !this.entries.has(id);
        if (added && this.entries.size >= MAX_CHAT_DRAFTS) return "capacity";
        this.entries.set(id, { target, text });
        if (added) this.publishPresence();
        return "saved";
      },
      clear: () => { if (current()) this.deleteEntry(id); },
      close: () => { if (this.visit?.token === token) this.visit = null; },
    };
  }
}
