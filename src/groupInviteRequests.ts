// The existing-account group invitation wire protocol is intentionally
// distinct from new-account capability links. IDs identify offers, not
// grants or group locators. All actions are current-session bound.
export type GroupInviteActor = {
  orgId: number; actorEmail: string; actorRole: "user" | "admin" | "root"; actorId: number | null;
};
export type GroupInviteScope =
  | (GroupInviteActor & { kind: "manager"; groupId: number })
  | (GroupInviteActor & { kind: "inbox"; actorRole: "user"; actorId: number });
export type GroupInvitationInboxScope = Extract<GroupInviteScope, { kind: "inbox" }>;
type InboxIdentity = { email: string; role: string };
type InboxOrganization = { org: { id: number } | null; members: { id: number; email: string; role: string }[] };
export function resolvedInvitationInbox(me: InboxIdentity, data: InboxOrganization | null, selectedOrg?: number): GroupInvitationInboxScope | null {
  if (me.role !== "user" || !data?.org || !Number.isSafeInteger(data.org.id) || data.org.id <= 0 ||
      (selectedOrg != null && selectedOrg !== data.org.id)) return null;
  const actor = data.members.find(m => m.email === me.email && m.role === "user");
  if (!actor || !Number.isSafeInteger(actor.id) || actor.id <= 0) return null;
  return { kind: "inbox", orgId: data.org.id, actorEmail: me.email, actorRole: "user", actorId: actor.id };
}
export function sameInvitationInbox(a: GroupInvitationInboxScope | null, b: GroupInvitationInboxScope | null): boolean {
  return !!a && !!b && a.actorId === b.actorId && a.actorEmail === b.actorEmail &&
    a.actorRole === b.actorRole && a.orgId === b.orgId;
}
type Timestamped = { id: string; created_at: number; expires_at: number };
export type IncomingInvite = Timestamped & { group_name: string };
export type OutgoingInvite = Timestamped & { recipient: number };
export type GroupInviteRow = IncomingInvite | OutgoingInvite;
export type InviteTarget = { id: number; name: string; email: string };
export type ManagerProof = {
  kind: "manager"; groupName: string; ownerId: number;
  people: InviteTarget[]; eligible: InviteTarget[];
};
type Proof = ManagerProof | { kind: "inbox" };
type Action =
  | { action: "inbox" }
  | { action: "outbox"; group_id: number }
  | { action: "issue"; group_id: number; recipient_id: number }
  | { action: "revoke"; group_id: number; id: string }
  | { action: "accept" | "decline"; id: string };
type Decision = "accept" | "decline" | "revoke";
type Result = { invitations: GroupInviteRow[] } | { id: string } | { ok: true };
type View = { phase: "idle" | "busy" | "ready" | "error" | "closed"; rows: GroupInviteRow[]; proof?: Proof; message?: string };
const validId = (value: unknown): value is string => typeof value === "string" && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export async function requestGroupInvite(action: Action, signal: AbortSignal, send: typeof fetch = fetch): Promise<Result> {
  if (signal.aborted) throw new Error("Invitation visit ended");
  const n = Object.keys(action).length;
  if (action.action === "inbox" ? n !== 1
    : action.action === "outbox" ? n !== 2 || !positive(action.group_id)
    : action.action === "issue" ? n !== 3 || !positive(action.group_id) || !positive(action.recipient_id)
    : action.action === "revoke" ? n !== 3 || !positive(action.group_id) || !validId(action.id)
    : !["accept", "decline"].includes(action.action) || n !== 2 || !validId(action.id)) {
    throw new Error("Invalid invitation action");
  }
  const response = await send("/api/group-invitations", {
    method: "POST", credentials: "same-origin", mode: "same-origin", redirect: "error",
    cache: "no-store", referrerPolicy: "no-referrer", signal,
    headers: { "Content-Type": "application/json", "X-Cortex-Membership-Action": "1" },
    body: JSON.stringify(action),
  });
  if (!response.ok) throw new Error("Invitation operation refused or unavailable");
  const value: unknown = await response.json();
  if (signal.aborted || !record(value) || Object.keys(value).length !== 1) throw new Error("Invitation operation could not be confirmed");
  if (action.action === "issue") {
    if (!validId(value.id)) throw new Error("Invitation creation could not be confirmed");
    return { id: value.id };
  }
  if (action.action !== "inbox" && action.action !== "outbox") {
    if (value.ok !== true) throw new Error("Invitation decision could not be confirmed");
    return { ok: true };
  }
  if (!Array.isArray(value.invitations) || value.invitations.length > (action.action === "inbox" ? 20 : 64)) throw new Error("Invalid invitation list");
  const ids = new Set<string>();
  const invitations = value.invitations.map((v: unknown): GroupInviteRow => {
    if (!record(v) || Object.keys(v).length !== 4 || !validId(v.id) || ids.has(v.id) || !positive(v.created_at) ||
      !positive(v.expires_at) || v.expires_at <= v.created_at || v.expires_at - v.created_at > 259200 || v.expires_at > 8640000000000) throw new Error("Invalid invitation");
    ids.add(v.id);
    const base = { id: v.id, created_at: v.created_at, expires_at: v.expires_at };
    if (action.action === "inbox") {
      if (typeof v.group_name !== "string" || Array.from(v.group_name).length > 160) throw new Error("Invalid group label");
      return { ...base, group_name: v.group_name };
    }
    if (!positive(v.recipient)) throw new Error("Invalid invited account");
    return { ...base, recipient: v.recipient };
  });
  return { invitations };
}
const sameRow = (a: GroupInviteRow, b: GroupInviteRow) =>
  a.id === b.id && a.created_at === b.created_at && a.expires_at === b.expires_at &&
  ("group_name" in a ? "group_name" in b && a.group_name === b.group_name : "recipient" in b && a.recipient === b.recipient);
const sameTarget = (a: InviteTarget, b: InviteTarget) => a.id === b.id && a.name === b.name && a.email === b.email;

export class GroupInvitationVisit {
  private scope: GroupInviteScope;
  private prove: (signal: AbortSignal) => Promise<Proof>;
  private send: (action: Action, signal: AbortSignal) => Promise<Result>;
  private activeScope: () => boolean;
  private changed: (view: View) => void;
  private accepted: () => void;
  private abort = new AbortController();
  private view: View = { phase: "idle", rows: [] };
  private busy = false;
  constructor(scope: GroupInviteScope, prove: (signal: AbortSignal) => Promise<Proof>,
    send: (action: Action, signal: AbortSignal) => Promise<Result>, activeScope: () => boolean,
    changed: (view: View) => void, accepted: () => void) {
    this.scope = { ...scope }; this.prove = prove; this.send = send; this.activeScope = activeScope;
    this.changed = changed; this.accepted = accepted;
  }
  private active() { return !this.abort.signal.aborted && this.activeScope(); }
  get current(): View { return this.active() ? { ...this.view, rows: [...this.view.rows] } : { phase: "closed", rows: [] }; }
  dispose() { this.abort.abort(); this.view = { phase: "closed", rows: [] }; }
  private publish(view: View) { if (this.active()) { this.view = view; this.changed(this.current); } }
  private requireActive() { if (!this.active()) throw new Error("Invitation visit ended"); }
  private async proof() {
    this.requireActive();
    const proof = await this.prove(this.abort.signal);
    this.requireActive();
    if (proof.kind !== this.scope.kind) throw new Error("Invitation scope changed");
    return proof;
  }
  private async list() {
    const action: Action = this.scope.kind === "manager" ? { action: "outbox", group_id: this.scope.groupId } : { action: "inbox" };
    const proof = await this.proof();
    const result = await this.send(action, this.abort.signal);
    const fresh = await this.proof();
    if (proof.kind === "manager" && (fresh.kind !== "manager" || proof.ownerId !== fresh.ownerId || proof.groupName !== fresh.groupName)) throw new Error("Invitation scope changed");
    if (!("invitations" in result)) throw new Error("Invitation list unavailable");
    return { rows: result.invitations, proof: fresh };
  }
  private async run(operation: (markSent: () => void) => Promise<void>, mutation: boolean) {
    if (this.busy || !this.active()) return;
    this.busy = true;
    this.publish({ ...this.view, phase: "busy", message: undefined });
    let sent = false;
    try { await operation(() => { sent = true; }); }
    catch { this.publish({ phase: "error", rows: [], message: sent
      ? "The invitation change was not confirmed. Refresh pending invitations and current membership before trying again."
      : mutation ? "No invitation change was sent. Refresh to check the current invitation and your access."
      : "Invitations are unavailable. Refresh to check your current access." }); }
    finally { this.busy = false; }
  }
  refresh() { return this.run(async () => { this.publish({ phase: "ready", ...await this.list() }); }, false); }
  issue(target: InviteTarget, groupName: string, intent: "confirm-group-label-disclosure") {
    const scope = this.scope;
    const reviewed = this.view.proof;
    if (scope.kind !== "manager" || this.view.phase !== "ready" || reviewed?.kind !== "manager" ||
      intent !== "confirm-group-label-disclosure" || reviewed.groupName !== groupName ||
      !reviewed.eligible.some(p => sameTarget(p, target))) return;
    return this.run(async markSent => {
      const fresh = await this.list();
      if (fresh.proof.kind !== "manager" || fresh.proof.ownerId !== reviewed.ownerId ||
        fresh.proof.groupName !== groupName || !fresh.proof.eligible.some(p => sameTarget(p, target)) ||
        fresh.rows.some(r => "recipient" in r && r.recipient === target.id)) throw new Error("Invitation target changed");
      this.requireActive();
      markSent();
      const response = await this.send({ action: "issue", group_id: scope.groupId, recipient_id: target.id }, this.abort.signal);
      if (!("id" in response)) throw new Error("Invitation creation unconfirmed");
      try {
        const list = await this.list();
        this.publish({ phase: "ready", ...list, message: "Invitation created. Membership will change only if the recipient accepts." });
      } catch {
        this.publish({ phase: "error", rows: [], message: "Invitation creation confirmed. Refresh to see the current pending list." });
      }
    }, true);
  }
  decide(row: GroupInviteRow, decision: Decision, intent: "confirm-invitation-decision") {
    const scope = this.scope;
    const prior = this.view.proof;
    if (intent !== "confirm-invitation-decision" || !["accept", "decline", "revoke"].includes(decision) || this.view.phase !== "ready" ||
      (scope.kind === "manager" ? decision !== "revoke" || !("recipient" in row) : decision === "revoke" || !("group_name" in row)) ||
      !this.view.rows.some(r => sameRow(r, row))) return;
    return this.run(async markSent => {
      const fresh = await this.list();
      if (!fresh.rows.some(r => sameRow(r, row)) ||
        (prior?.kind === "manager" && (fresh.proof.kind !== "manager" || prior.ownerId !== fresh.proof.ownerId || prior.groupName !== fresh.proof.groupName))) throw new Error("Invitation changed");
      this.requireActive();
      const action: Action = scope.kind === "manager"
        ? { action: "revoke", group_id: scope.groupId, id: row.id }
        : { action: decision === "accept" ? "accept" : "decline", id: row.id };
      markSent();
      const result = await this.send(action, this.abort.signal);
      if (!("ok" in result)) throw new Error("Invitation decision unconfirmed");
      let proof: Proof;
      try {
        proof = await this.proof();
      } catch {
        // The server acknowledged the decision. Do not replay it or expose
        // the previous rows if we cannot re-establish this visit's scope.
        this.publish({ phase: "error", rows: [], message: decision === "accept"
          ? "Invitation accepted. Reload the workspace to see your current groups."
          : "Invitation decision saved. Refresh invitations to see the current list." });
        return;
      }
      this.publish({ phase: "ready", proof, rows: fresh.rows.filter(r => r.id !== row.id),
        message: decision === "accept" ? "Accepted. Refreshing your groups; open the group deliberately." :
          decision === "decline" ? "Invitation declined." : "Invitation revoked." });
      if (decision === "accept" && this.active()) {
        try { this.accepted(); } catch { /* parent refresh cannot undo a confirmed decision */ }
      }
    }, true);
  }
}
