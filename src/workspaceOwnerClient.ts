import type { Group, GroupDetail, Me, Member, OrgData, Workspace } from "./api";

export type WorkspaceOwnerScope = {
  orgId: number; groupId: number; workspaceId: number;
  actorEmail: string; actorRole: string; actorId: number | null;
};
export type WorkspaceOwnerReview = {
  workspace: Workspace; group: Group; owner: Member | null;
  canManage: boolean; candidates: Member[];
};
export class WorkspaceOwnerStale extends Error {}
export class WorkspaceOwnerUnconfirmed extends Error {}
function unavailable(): never {
  throw new WorkspaceOwnerStale("Workspace ownership or access changed. Refresh and review again.");
}

async function ownerJson<T>(path: string, init: RequestInit, send: typeof fetch): Promise<T> {
  const response = await send(path, {
    ...init, credentials: "same-origin", cache: "no-store", redirect: "error",
  });
  if (!response.ok) unavailable();
  return await response.json() as T;
}
function matchingWorkspace(a: Workspace, b: Workspace) {
  return a.id === b.id && a.group_id === b.group_id && a.created_by === b.created_by &&
    a.name === b.name && a.slug === b.slug;
}
function matchingGroup(a: Group, b: Group) {
  return a.id === b.id && a.org_id === b.org_id && a.scope === b.scope &&
    a.created_by === b.created_by && a.name === b.name;
}
function samePerson(a: Member, b: Member) {
  return a.id === b.id && a.email === b.email && a.role === b.role && a.name === b.name;
}

// The organization roster and group detail are both needed: a group member
// ID alone does not establish a current same-organization account. Neither
// response is a grant; the existing handoff route also checks fresh authority
// and membership atomically with the write.
export async function readWorkspaceOwner(
  scope: WorkspaceOwnerScope, signal: AbortSignal, send: typeof fetch = fetch,
): Promise<WorkspaceOwnerReview> {
  const init = { signal, referrerPolicy: "no-referrer" as const };
  const actor = await ownerJson<Me>("/api/me", init, send);
  if (actor.email !== scope.actorEmail || actor.role !== scope.actorRole) unavailable();
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  const [org, detail] = await Promise.all([
    ownerJson<OrgData>(`/api/org?org=${scope.orgId}`, init, send),
    ownerJson<GroupDetail>(`/api/groups/${scope.groupId}`, init, send),
  ]);
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  const group = detail.group;
  const groupInOrg = org.groups.find(g => g.id === scope.groupId);
  const workspace = detail.workspaces.find(w => w.id === scope.workspaceId);
  const workspaceInOrg = org.workspaces.find(w => w.id === scope.workspaceId);
  if (org.org?.id !== scope.orgId || group.id !== scope.groupId || group.org_id !== scope.orgId ||
      (group.scope !== "org" && group.scope !== "group") ||
      !groupInOrg || !matchingGroup(group, groupInOrg) || !workspace ||
      workspace.group_id !== group.id || !workspaceInOrg || !matchingWorkspace(workspace, workspaceInOrg)) unavailable();
  const account = org.members.find(m => m.email === scope.actorEmail);
  const root = actor.role === "root" && org.isOwner && scope.actorId === null;
  if (!root && (org.isOwner || !account || account.id !== scope.actorId ||
      account.role !== actor.role || (actor.role !== "admin" && actor.role !== "user"))) unavailable();
  if (!root && actor.role === "user" && group.scope === "group" &&
      !detail.member_ids.includes(scope.actorId!)) unavailable();
  const canManage = root || actor.role === "admin" || workspace.created_by === scope.actorId ||
    group.created_by === scope.actorId;
  // A different eligible manager may sign in while the parallel roster and
  // group reads are pending. Recheck the reviewed identity before exposing
  // candidates or letting the confirmation proceed to the existing write.
  const currentActor = await ownerJson<Me>("/api/me", init, send);
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  if (currentActor.email !== scope.actorEmail || currentActor.role !== scope.actorRole) unavailable();
  return {
    group, workspace, canManage,
    owner: org.members.find(m => m.id === workspace.created_by) ?? null,
    candidates: canManage ? org.members.filter(m => m.id !== workspace.created_by &&
      (m.role === "user" || m.role === "admin") &&
      (group.scope === "org" || detail.member_ids.includes(m.id))) : [],
  };
}

export async function handoffWorkspaceOwner(
  scope: WorkspaceOwnerScope, review: WorkspaceOwnerReview, target: Member,
  confirmed: boolean, signal: AbortSignal, send: typeof fetch = fetch,
): Promise<void> {
  if (!confirmed || !review.canManage || !review.candidates.some(m => samePerson(m, target))) unavailable();
  const fresh = await readWorkspaceOwner(scope, signal, send);
  if (!fresh.canManage || !matchingWorkspace(fresh.workspace, review.workspace) ||
      !matchingGroup(fresh.group, review.group) || !fresh.candidates.some(m => samePerson(m, target))) unavailable();
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  try {
    const result = await ownerJson<{ ok: boolean }>(`/api/workspaces/${scope.workspaceId}/owner`, {
      method: "POST", signal, referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json", "X-Cortex-Membership-Action": "1" },
      body: JSON.stringify({ user_id: target.id, expected_owner_id: review.workspace.created_by, expected_group_id: scope.groupId }),
    }, send);
    if (result.ok !== true) throw new Error("Invalid acknowledgement");
  } catch {
    // Never retry a write: an interrupted response may follow its commit.
    throw new WorkspaceOwnerUnconfirmed("Ownership change not confirmed. Review the current owner before trying again.");
  }
}
