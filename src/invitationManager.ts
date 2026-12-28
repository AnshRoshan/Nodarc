// Scoped, one-time invitation management. All mutations and private clipboard
// actions require explicit intent. No link or token appears in view state.
export type ManagerScope = Readonly<{
  email: string; role: "admin" | "root"; orgId: number; orgName: string; actorId?: number;
}>;
export type PendingInvitation = Readonly<{
  id: string; username: string; created_at: number; expires_at: number;
}>;
type Action =
  | { action: "list"; org_id: number }
  | { action: "issue"; org_id: number; username: string }
  | { action: "revoke"; org_id: number; id: string };
type View = {
  phase: "idle" | "busy" | "ready" | "denied" | "error" | "closed";
  rows: readonly PendingInvitation[];
  share?: PendingInvitation;
  message?: string;
};
type Transport = {
  verify: (scope: ManagerScope, signal: AbortSignal) => Promise<boolean>;
  request: (action: Action, signal: AbortSignal) => Promise<unknown>;
};
const TTL = 86400;
const encoder = new TextEncoder();
const hex = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
function record(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
export function normalizeInviteUsername(raw: string): string | null {
  // Rust's trim/whitespace differs from JS trim for U+0085/FEFF.
  const value = raw.replace(/^[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g, "").toLowerCase();
  return value && encoder.encode(value).length <= 120 &&
    !/[\x00-\x20\x7f-\x9f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/.test(value) &&
    !Array.from(value).some(c => c.length === 1 && /[\ud800-\udfff]/.test(c)) ? value : null;
}
function parseRow(v: unknown): PendingInvitation | null {
  if (!record(v) || Object.keys(v).length !== 4 || !hex(v.id) ||
      typeof v.username !== "string" || normalizeInviteUsername(v.username) !== v.username ||
      typeof v.created_at !== "number" || !Number.isSafeInteger(v.created_at) || v.created_at < 0 ||
      typeof v.expires_at !== "number" || !Number.isSafeInteger(v.expires_at) ||
      v.expires_at <= v.created_at || v.expires_at - v.created_at > TTL ||
      v.expires_at > 8640000000000) return null;
  return Object.freeze({ id: v.id, username: v.username, created_at: v.created_at, expires_at: v.expires_at });
}
function parseList(value: unknown): PendingInvitation[] {
  if (!record(value) || Object.keys(value).length !== 1 || !Array.isArray(value.invitations) || value.invitations.length > 100) throw new Error("Invalid invitation list");
  const ids = new Set<string>();
  return value.invitations.map(v => {
    const row = parseRow(v);
    if (!row || ids.has(row.id)) throw new Error("Invalid invitation list");
    ids.add(row.id);
    return row;
  });
}
function sameRow(a: PendingInvitation, b: PendingInvitation) {
  return a.id === b.id && a.username === b.username && a.created_at === b.created_at && a.expires_at === b.expires_at;
}
function originLink(origin: string, token: string): string | null {
  try {
    const url = new URL(origin);
    if (url.origin !== origin || !hex(token)) return null;
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return null;
    return url.origin + "/#invite=" + token;
  } catch { return null; }
}
export function canShareInvitations(origin: string): boolean {
  return originLink(origin, "0".repeat(64)) !== null;
}

// ClipboardItem with promised contents starts the platform write during
// the user's activation, but only receives the capability once the same
// current-scope and pending-invitation checks have completed.
type ClipboardWriter = (verified: Promise<string>, signal: AbortSignal) => Promise<void>;
export function invitationClipboardWriter(
  clipboard: Pick<Clipboard, "write" | "writeText"> | undefined,
  Item: typeof ClipboardItem | undefined,
): ClipboardWriter | null {
  if (!clipboard) return null;
  const textOnly: ClipboardWriter | null = typeof clipboard.writeText === "function"
    ? async (verified, signal) => {
        const link = await verified;
        if (signal.aborted) throw new Error("Invitation visit ended");
        await clipboard.writeText(link);
      }
    : null;
  if (Item && typeof clipboard.write === "function") {
    return (verified, signal) => {
      const content = verified.then(link => {
        if (signal.aborted) throw new Error("Invitation visit ended");
        return new Blob([link], { type: "text/plain" });
      });
      // A constructor or clipboard permission failure may occur before the
      // platform subscribes to this data promise.
      void content.catch(() => {});
      let item: ClipboardItem;
      try { item = new Item({ "text/plain": content }); }
      catch (error) {
        // Some implementations expose ClipboardItem without accepting promise
        // data. No native write has started; only here may we use the fallback.
        if (textOnly) return textOnly(verified, signal);
        throw error;
      }
      // Never automatically write again if the platform write rejects.
      return clipboard.write([item]);
    };
  }
  return textOnly;
}

class ScopeLost extends Error {}
export function managerTransport(fetch: typeof globalThis.fetch): Transport {
  async function requestJson(path: string, signal: AbortSignal, action?: Action) {
    const response = await fetch(path, {
      method: action ? "POST" : "GET", credentials: "same-origin", mode: "same-origin",
      cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", signal,
      ...(action ? {
        headers: { "Content-Type": "application/json", "X-Cortex-Invite-Action": "1" },
        body: JSON.stringify(action),
      } : {}),
    });
    if (response.status === 401 || response.status === 403 || response.status === 404) throw new ScopeLost();
    if (!response.ok) throw new Error("Invitation operation not confirmed");
    return response.json();
  }
  return {
    async verify(scope, signal) {
      // Revalidate the signed-in manager before every operation and again
      // before exposing any results. The backend is the actual authority.
      const me = await requestJson("/api/me", signal);
      if (!record(me) || me.role !== scope.role || me.email !== scope.email) return false;
      if (scope.role === "root") {
        const result = await requestJson("/api/admin/orgs", signal);
        return record(result) && Array.isArray(result.orgs) &&
          result.orgs.some(r => record(r) && r.id === scope.orgId && r.name === scope.orgName);
      }
      const result = await requestJson("/api/admin/users", signal);
      return record(result) && Array.isArray(result.users) && result.users.some(r => record(r) &&
        r.id === scope.actorId && r.email === scope.email && r.role === "admin" &&
        r.org_id === scope.orgId && r.org_name === scope.orgName);
    },
    request: (action, signal) => requestJson("/api/org-invitations", signal, action),
  };
}

type Capability = { row: PendingInvitation; token: string; deadline: number };
const capabilities = new WeakMap<InvitationManager, Capability>();

export class InvitationManager {
  private view: View = { phase: "idle", rows: [] };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private abort = new AbortController();
  private busy = false;
  private disposed = false;

  private scope: ManagerScope;
  private transport: Transport;
  private isCurrent: () => boolean;
  private changed: (view: View) => void;
  constructor(scope: ManagerScope, transport: Transport, isCurrent: () => boolean, changed: (view: View) => void) {
    this.scope = { ...scope };
    this.transport = transport;
    this.isCurrent = isCurrent;
    this.changed = changed;
  }
  private active() { return !this.disposed && !this.abort.signal.aborted && this.isCurrent(); }
  get current(): View { return this.active() ? { ...this.view, rows: [...this.view.rows] } : { phase: "closed", rows: [] }; }
  private publish(phase: View["phase"], rows: readonly PendingInvitation[] = this.view.rows, message?: string) {
    if (!this.active()) return;
    this.view = { phase, rows, share: capabilities.get(this)?.row, message };
    this.changed(this.current);
  }
  private clear() {
    capabilities.delete(this);
    clearTimeout(this.timer);
    this.timer = undefined;
  }
  discardLink() {
    if (!this.active() || this.busy) return;
    this.clear();
    this.publish(this.view.phase, this.view.rows, "Private link discarded. Revoke it and create another if needed.");
  }
  dispose() {
    this.disposed = true;
    this.abort.abort();
    this.clear();
    this.view = { phase: "closed", rows: [] };
  }
  private async verified() {
    if (!this.active() || !await this.transport.verify(this.scope, this.abort.signal) || !this.active()) throw new ScopeLost();
  }
  private async run(operation: (markSent: () => void) => Promise<void>, mutation = false, begin?: () => void) {
    if (!this.active() || this.busy) return;
    this.busy = true;
    this.publish("busy");
    let sent = false;
    try {
      begin?.();
      await this.verified();
      await operation(() => { sent = true; });
    } catch (e) {
      this.clear();
      if (this.active()) this.publish(e instanceof ScopeLost ? "denied" : "error", [],
        e instanceof ScopeLost ? "Invitation access or this request was refused. Check the organization, permissions, or member seat limit, then refresh." :
          sent ? "The change was not confirmed. Refresh pending invitations before trying again." :
            mutation ? "No invitation change was sent. Refresh pending invitations before trying again." : "Invitation list unavailable. Refresh to try again.");
    } finally { this.busy = false; }
  }
  private async list() {
    const result = parseList(await this.transport.request({ action: "list", org_id: this.scope.orgId }, this.abort.signal));
    await this.verified();
    if (capabilities.get(this) && !result.some(row => sameRow(row, capabilities.get(this)!.row))) this.clear();
    return result;
  }
  refresh() { return this.run(async () => this.publish("ready", await this.list())); }
  issue(raw: string, origin: string, intent: "create-link") {
    const username = normalizeInviteUsername(raw);
    if (!username || intent !== "create-link" || !canShareInvitations(origin) ||
        this.view.phase !== "ready" || capabilities.get(this)) return;
    const pendingMessage = "An invitation for this username is already pending. Refresh to check its status, or explicitly revoke it before creating a new link.";
    if (this.view.rows.some(row => row.username === username)) {
      this.publish("ready", this.view.rows, pendingMessage);
      return;
    }
    return this.run(async markSent => {
      // A previous refresh is not authority to issue: another manager may
      // already have created a pending link. Check the admitted current list.
      const rows = await this.list();
      if (rows.some(row => row.username === username)) {
        this.publish("ready", rows, pendingMessage);
        return;
      }
      markSent();
      const value = await this.transport.request({ action: "issue", org_id: this.scope.orgId, username }, this.abort.signal);
      if (!record(value) || Object.keys(value).length !== 2 || !hex(value.token)) throw new Error("Invalid invitation");
      const row = parseRow(value.invitation);
      if (!row || row.username !== username || row.id === value.token || !originLink(origin, value.token)) throw new Error("Invalid invitation");
      await this.verified();
      const ms = Math.min(TTL * 1000, row.expires_at * 1000 - Date.now());
      if (ms <= 0) throw new Error("Expired invitation");
      capabilities.set(this, { row, token: value.token, deadline: performance.now() + ms });
      this.timer = setTimeout(() => {
        this.clear();
        this.publish(this.view.phase, this.view.rows);
      }, ms);
      const remaining = rows.filter(i => i.id !== row.id && i.username !== row.username);
      this.publish("ready", [row, ...remaining], "Created. Copy the private link now or discard it.");
    }, true);
  }
  revoke(id: string, intent: "confirm-revoke") {
    if (intent !== "confirm-revoke" || !hex(id) || this.view.phase !== "ready" || !this.view.rows.some(r => r.id === id)) return;
    return this.run(async markSent => {
      markSent();
      const result = await this.transport.request({ action: "revoke", org_id: this.scope.orgId, id }, this.abort.signal);
      if (!record(result) || result.ok !== true || Object.keys(result).length !== 1) throw new Error("Unconfirmed revocation");
      await this.verified();
      if (capabilities.get(this)?.row.id === id) this.clear();
      this.publish("ready", this.view.rows.filter(r => r.id !== id), "Invitation revoked.");
    }, true);
  }
  copy(origin: string, beginWrite: ClipboardWriter, intent: "copy-privately") {
    if (intent !== "copy-privately" || !this.active() || this.busy ||
        this.view.phase !== "ready" || !capabilities.get(this) || !canShareInvitations(origin)) return;
    let expose!: (link: string) => void;
    let refuse!: (reason: Error) => void;
    const verified = new Promise<string>((resolve, reject) => { expose = resolve; refuse = reject; });
    // The native write may reject before subscribing to its delayed contents.
    void verified.catch(() => {});
    const cancel = () => refuse(new Error("Private invitation link not authorized"));
    let denied = false;
    let outcome = Promise.resolve(false);
    const failed = () => { denied = true; cancel(); return false; };
    return this.run(async () => {
      const rows = await this.list();
      const share = capabilities.get(this);
      if (!share || performance.now() >= share.deadline || Date.now() >= share.row.expires_at * 1000 || !this.active()) {
        this.clear();
        this.publish("ready", rows, "Private link no longer available.");
        return;
      }
      const link = originLink(origin, share.token);
      if (!link || !this.active()) throw new ScopeLost();
      if (!denied) expose(link);
      if (!await outcome) {
        if (this.active()) this.publish("ready", rows, "Clipboard was denied. Try Copy again while this private link is available.");
        return;
      }
      // No second copy of this capability. Clipboard is the deliberate
      // handoff; the application cannot retract an external clipboard copy.
      this.clear();
      this.publish("ready", rows, "Copied privately. Send it only to the intended person using a trusted channel.");
    }, false, () => {
      // This callback runs synchronously inside the actual click, after
      // taking the single-flight lock and before an asynchronous verify.
      this.abort.signal.addEventListener("abort", cancel, { once: true });
      if (!this.active()) { failed(); return; }
      try { outcome = Promise.resolve(beginWrite(verified, this.abort.signal)).then(() => true, failed); }
      catch { failed(); }
    }).finally(() => {
      cancel();
      this.abort.signal.removeEventListener("abort", cancel);
    });
  }
}
