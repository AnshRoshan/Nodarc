import type { Group, GroupDetail, Me, Member, OrgData } from "./api";

export type MembershipScope = {
  groupId: number;
  orgId: number;
  actorEmail: string;
  actorRole: string;
};

export type MembershipSnapshot = {
  detail: GroupDetail;
  roster: Member[];
  actorId: number | null;
  canManage: boolean;
  canLeave: boolean;
};

export type BulkMembershipAction = { kind: "add_all" | "add_selected"; expectedOwnerId: number; memberIds: number[] };

export type MembershipAction =
  | { kind: "transfer"; expectedOwnerId: number; memberId: number }
  | { kind: "leave"; expectedOwnerId: number }
  | { kind: "add" | "remove"; expectedOwnerId: number; memberId: number }
  | BulkMembershipAction;

export function isBulkEnrollment(action: MembershipAction | null): action is BulkMembershipAction {
  return action?.kind === "add_all" || action?.kind === "add_selected";
}

export class MembershipUnavailable extends Error {
  readonly groupAccessLost: boolean;
  constructor(message: string, groupAccessLost = false) {
    super(message);
    this.groupAccessLost = groupAccessLost;
  }
}

// These endpoints consume plain same-origin JSON, not encrypted chat bodies.
// Never retry a mutation automatically; an interrupted acknowledgement may
// arrive after the server has committed its membership change.
export async function membershipJson<T>(
  path: string,
  init: RequestInit,
  send: typeof fetch = fetch,
): Promise<T> {
  const response = await send(path, {
    ...init, credentials: "same-origin", cache: "no-store", redirect: "error",
  });
  if (!response.ok) {
    if ([401, 403, 404].includes(response.status)) throw new MembershipUnavailable("Group access is unavailable.");
    throw new Error(response.status === 409 ? "Membership changed. Refresh and confirm again." : "The request could not be completed.");
  }
  return await response.json() as T;
}

export async function readMembership(
  scope: MembershipScope,
  signal: AbortSignal,
  send: typeof fetch = fetch,
): Promise<MembershipSnapshot> {
  const identity = await membershipJson<Me>("/api/me", { signal }, send);
  if (identity.email !== scope.actorEmail || identity.role !== scope.actorRole) {
    throw new MembershipUnavailable("The signed-in account changed.");
  }
  const [data, detail] = await Promise.all([
    membershipJson<OrgData>(`/api/org?org=${scope.orgId}`, { signal }, send),
    membershipJson<GroupDetail>(`/api/groups/${scope.groupId}`, { signal }, send).catch(error => {
      if (error instanceof MembershipUnavailable) throw new MembershipUnavailable(error.message, true);
      throw error;
    }),
  ]);
  if (data.org?.id !== scope.orgId || detail.group.id !== scope.groupId ||
      detail.group.org_id !== scope.orgId || detail.group.scope !== "group" ||
      !data.groups.some(g => g.id === scope.groupId && g.org_id === scope.orgId && g.scope === "group")) {
    throw new MembershipUnavailable("Group access is unavailable.", true);
  }
  const actor = data.members.find(m => m.email === scope.actorEmail);
  const root = identity.role === "root" && data.isOwner;
  if ((!root && (!actor || actor.role !== identity.role)) ||
      (identity.role === "root" && !root)) {
    throw new MembershipUnavailable("The signed-in account changed.");
  }
  const manager = root || identity.role === "admin";
  const enrolled = actor != null && detail.member_ids.includes(actor.id);
  const owner = actor != null && detail.group.created_by === actor.id;
  if (!manager && !enrolled) throw new MembershipUnavailable("Group access is unavailable.", true);
  return {
    detail, roster: data.members, actorId: actor?.id ?? null,
    canManage: manager || owner,
    canLeave: identity.role === "user" && enrolled && !owner,
  };
}

// Selection deliberately matches the existing per-account Add affordance:
// no owner, viewer, already-enrolled account or cross-roster ID.
export function selectableEnrollmentIds(snapshot: MembershipSnapshot): Set<number> {
  if (!snapshot.canManage) return new Set<number>();
  const enrolled = new Set(snapshot.detail.member_ids);
  return new Set(snapshot.roster.filter(m => m.id !== snapshot.detail.group.created_by &&
    m.id !== snapshot.actorId && !enrolled.has(m.id) && (m.role === "user" || m.role === "admin")).map(m => m.id));
}
export function eligible(snapshot: MembershipSnapshot, action: MembershipAction): boolean {
  if (snapshot.detail.group.created_by !== action.expectedOwnerId) return false;
  if (action.kind === "leave") return snapshot.canLeave;
  if (isBulkEnrollment(action)) {
    const enrolled = new Set(snapshot.detail.member_ids);
    const candidates = action.kind === "add_selected" ? selectableEnrollmentIds(snapshot) :
      new Set(snapshot.roster.filter(m => m.id !== snapshot.detail.group.created_by &&
        !enrolled.has(m.id)).map(m => m.id));
    return snapshot.canManage && action.memberIds.length > 0 &&
      (action.kind === "add_selected" || action.memberIds.length === candidates.size) &&
      new Set(action.memberIds).size === action.memberIds.length &&
      action.memberIds.every(id => candidates.has(id));
  }
  if (!snapshot.canManage || action.memberId === action.expectedOwnerId ||
      !snapshot.roster.some(m => m.id === action.memberId)) return false;
  const enrolled = snapshot.detail.member_ids.includes(action.memberId);
  if (action.kind === "add") return !enrolled;
  if (action.kind === "remove") return enrolled;
  return enrolled;
}

// The login identifies the account when people share a display name. Keep
// the ordinary, non-manager roster display unchanged.
export function membershipAccountLabel(person: Pick<Member, "name" | "email">): string {
  return person.name && person.name !== person.email ? `${person.name} (${person.email})` : person.email;
}

function reviewedTargetMatches(before: MembershipSnapshot, after: MembershipSnapshot, action: MembershipAction) {
  if (action.kind === "leave") return true;
  if (isBulkEnrollment(action)) {
    if (before.detail.group.name !== after.detail.group.name || !eligible(before, action)) return false;
    const previous = new Map(before.roster.map(m => [m.id, m] as const));
    const current = new Map(after.roster.map(m => [m.id, m] as const));
    return action.memberIds.every(id => {
      const a = previous.get(id), b = current.get(id);
      return !!a && !!b && a.name === b.name && a.email === b.email &&
        (action.kind !== "add_selected" || a.role === b.role);
    });
  }
  const reviewed = before.roster.find(m => m.id === action.memberId);
  const current = after.roster.find(m => m.id === action.memberId);
  return !!reviewed && !!current && reviewed.email === current.email && reviewed.name === current.name;
}

export async function changeMembership(
  scope: MembershipScope,
  snapshot: MembershipSnapshot,
  action: MembershipAction,
  signal: AbortSignal,
  send: typeof fetch = fetch,
): Promise<void> {
  const fresh = await readMembership(scope, signal, send);
  if (fresh.actorId !== snapshot.actorId || !eligible(fresh, action) || !reviewedTargetMatches(snapshot, fresh, action)) {
    throw new Error("Membership changed. Refresh and confirm again.");
  }
  async function verifySelectedActor() {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    // A different signed-in manager may still be authorized by the server.
    // Never continue this reviewed batch on that other account's session.
    const actor = await membershipJson<Me>("/api/me", { signal }, send);
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    if (actor.email !== scope.actorEmail || actor.role !== scope.actorRole) {
      throw new MembershipUnavailable("The signed-in account changed.");
    }
  }
  if (action.kind === "add_selected") await verifySelectedActor();
  // A switched/closed visit must never initiate a mutation, even if a fake or
  // non-cooperative fetch adapter resolves after abort.
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  const group = `/api/groups/${scope.groupId}`;
  const marker = { "X-Cortex-Membership-Action": "1" };
  let result: { ok: boolean };
  if (action.kind === "transfer") {
    result = await membershipJson(`${group}/owner`, {
      method: "POST", signal, headers: { ...marker, "Content-Type": "application/json" },
      body: JSON.stringify({ expected_owner_id: action.expectedOwnerId, user_id: action.memberId }),
    }, send);
  } else if (action.kind === "leave") {
    result = await membershipJson(`${group}/leave`, { method: "POST", signal, headers: marker }, send);
  } else if (isBulkEnrollment(action)) {
    try {
      let first = true;
      for (const user_id of action.memberIds) {
        if (action.kind === "add_selected" && !first) await verifySelectedActor();
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        first = false;
        const added = await membershipJson<{ ok: boolean }>(`${group}/members`, {
          method: "POST", signal, headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ user_id }),
        }, send);
        if (added.ok !== true) throw new Error("Membership could not be confirmed.");
      }
      return;
    } catch {
      throw new Error("Some additions may have completed. Refresh membership before trying again.");
    }
  } else if (action.kind === "add") {
    result = await membershipJson(`${group}/members`, {
      method: "POST", signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_id: action.memberId }),
    }, send);
  } else {
    result = await membershipJson(`${group}/members/${action.memberId}`, { method: "DELETE", signal }, send);
  }
  if (result.ok !== true) throw new Error("Membership could not be confirmed. Refresh before trying again.");
}

export function updateMembershipGroup(group: Group, detail: GroupDetail): Group {
  return group.id === detail.group.id && group.org_id === detail.group.org_id
    ? { ...detail.group, member_count: detail.member_ids.length }
    : group;
}

// Remove only the departed group's workspaces. A DM or another group's
// editor may be selected at the same time as the membership dialog.
export function removeMembershipGroup(org: OrgData, groupId: number) {
  const inaccessible = new Set(org.workspaces.filter(w => w.group_id === groupId).map(w => w.id));
  return {
    inaccessible,
    remaining: {
      ...org,
      groups: org.groups.filter(g => g.id !== groupId),
      workspaces: org.workspaces.filter(w => !inaccessible.has(w.id)),
    },
  };
}
