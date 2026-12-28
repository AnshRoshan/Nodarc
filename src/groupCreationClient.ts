// The server authorizes each write. A visit also checks that its original
// account and organization still match before sending a name or navigating.
import type { Group, Me, OrgData } from "./api";

export type CreationScope = { orgId: number; actorId: number | null; email: string; role: string };
export type CreationKind = "group" | "personal";
type Reads = {
  me(signal: AbortSignal): Promise<Me | null>;
  org(id: number, signal: AbortSignal): Promise<OrgData>;
};
type Create = (name: string, org: number, kind: CreationKind, signal: AbortSignal) => Promise<{ group: Group }>;
export type CreateOutcome = { kind: "ack"; group: Group } | { kind: "unknown" | "unavailable" | "stale" };

export function sameCreationOrg(scope: CreationScope, data: OrgData | null) {
  return !!data && data.org?.id === scope.orgId && (scope.role === "root"
    || (scope.actorId != null && data.members.some(m => m.id === scope.actorId && m.email === scope.email && m.role === scope.role)));
}

export function matchesCreated(scope: CreationScope, name: string, kind: CreationKind, g: Group | undefined) {
  return !!g && Number.isSafeInteger(g.id) && g.id > 0 && g.org_id === scope.orgId && g.name === name
    && g.scope === kind && (scope.actorId === null || g.created_by === scope.actorId);
}

export async function createForVisit(scope: CreationScope, name: string, kind: CreationKind,
  signal: AbortSignal, reads: Reads, create: Create): Promise<CreateOutcome> {
  if (signal.aborted || !name.trim() || name !== name.trim()) return { kind: "stale" };
  try {
    const [me, data] = await Promise.all([reads.me(signal), reads.org(scope.orgId, signal)]);
    if (signal.aborted || me?.email !== scope.email || me.role !== scope.role || !sameCreationOrg(scope, data))
      return { kind: "stale" };
  } catch { return { kind: signal.aborted ? "stale" : "unavailable" }; }
  // Once dispatched, a failed response doesn't prove that the server rolled
  // back. Do not replay the write or guess the group by its non-unique name.
  try {
    const { group } = await create(name, scope.orgId, kind, signal);
    if (signal.aborted) return { kind: "stale" };
    return matchesCreated(scope, name, kind, group) ? { kind: "ack", group } : { kind: "unknown" };
  } catch { return { kind: signal.aborted ? "stale" : "unknown" }; }
}
