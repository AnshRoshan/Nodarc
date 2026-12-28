import type { Group, Me, OrgData, Workspace } from "./api";
import type { CreationScope } from "./groupCreationClient";

export type ProjectCreationScope = CreationScope & {
  group: Pick<Group, "id" | "org_id" | "name" | "scope" | "created_by">;
};
type Reads = { me(signal: AbortSignal): Promise<Me | null>; org(id: number, signal: AbortSignal): Promise<OrgData> };
type Create = (groupId: number, name: string, signal: AbortSignal) => Promise<{ workspace: Workspace }>;
export type ProjectCreationOutcome = { kind: "ack"; workspace: Workspace } | { kind: "unknown" | "unavailable" | "stale" };

export function sameProjectActor(scope: ProjectCreationScope, me: Me | null) {
  return !!me && me.email === scope.email && me.role === scope.role;
}
export function sameProjectGroup(scope: ProjectCreationScope, group: Group | undefined) {
  const expected = scope.group;
  return !!group && expected.org_id === scope.orgId && group.id === expected.id &&
    group.org_id === expected.org_id && group.name === expected.name &&
    group.scope === expected.scope && group.created_by === expected.created_by;
}
export function sameProjectScope(scope: ProjectCreationScope, data: OrgData | null) {
  return !!data && data.org?.id === scope.orgId && Array.isArray(data.groups) &&
    (scope.role === "root" ? scope.actorId === null && data.isOwner === true :
      scope.actorId !== null && Array.isArray(data.members) &&
      data.members.some(member => member?.id === scope.actorId && member.email === scope.email && member.role === scope.role)) &&
    data.groups.some(group => sameProjectGroup(scope, group));
}
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
export function matchesProjectAck(scope: ProjectCreationScope, name: string, workspace: Workspace | undefined) {
  return !!workspace && positive(workspace.id) && workspace.group_id === scope.group.id &&
    workspace.name === name && typeof workspace.slug === "string" && !!workspace.slug &&
    positive(workspace.created_by) && (scope.actorId === null || workspace.created_by === scope.actorId);
}
export function confirmedProject(scope: ProjectCreationScope, ack: Workspace, data: OrgData | null) {
  return matchesProjectAck(scope, ack.name, ack) && sameProjectScope(scope, data) &&
    Array.isArray(data?.workspaces) && data.workspaces.some(row =>
    !!row && row.id === ack.id && row.slug === ack.slug && row.created_by === ack.created_by &&
    matchesProjectAck(scope, ack.name, row));
}

export async function createProjectForVisit(scope: ProjectCreationScope, name: string, signal: AbortSignal,
  reads: Reads, create: Create): Promise<ProjectCreationOutcome> {
  if (signal.aborted || !name.trim() || name !== name.trim()) return { kind: "stale" };
  try {
    const [me, data] = await Promise.all([reads.me(signal), reads.org(scope.orgId, signal)]);
    if (signal.aborted || !sameProjectActor(scope, me) || !sameProjectScope(scope, data)) return { kind: "stale" };
  } catch {
    return { kind: signal.aborted ? "stale" : "unavailable" };
  }
  // Only the existing server-authorized route can create. If it was reached,
  // an unavailable or malformed receipt is NOT evidence of rollback.
  try {
    const { workspace } = await create(scope.group.id, name, signal);
    if (signal.aborted) return { kind: "stale" };
    return matchesProjectAck(scope, name, workspace) ? { kind: "ack", workspace } : { kind: "unknown" };
  } catch {
    return { kind: signal.aborted ? "stale" : "unknown" };
  }
}
