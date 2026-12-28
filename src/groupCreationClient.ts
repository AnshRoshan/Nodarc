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

export function sameCreationActor(scope: CreationScope, me: Me | null) {
  return !!me && me.email === scope.email && me.role === scope.role;
}
export function sameCreationOrg(scope: CreationScope, data: OrgData | null) {
  return !!data && data.org?.id === scope.orgId && (scope.role === "root"
    ? scope.actorId === null && data.isOwner === true
    : scope.actorId != null && Array.isArray(data.members) &&
      data.members.some(m => m?.id === scope.actorId && m.email === scope.email && m.role === scope.role));
}

export function matchesCreated(scope: CreationScope, name: string, kind: CreationKind, g: Group | undefined) {
  return !!g && Number.isSafeInteger(g.id) && g.id > 0 && g.org_id === scope.orgId && g.name === name
    && g.scope === kind && Number.isSafeInteger(g.created_by) && g.created_by > 0 &&
    (scope.actorId === null || g.created_by === scope.actorId);
}

export async function createForVisit(scope: CreationScope, name: string, kind: CreationKind,
  signal: AbortSignal, reads: Reads, create: Create): Promise<CreateOutcome> {
  if (signal.aborted || !name.trim() || name !== name.trim()) return { kind: "stale" };
  try {
    const [me, data] = await Promise.all([reads.me(signal), reads.org(scope.orgId, signal)]);
    if (signal.aborted || !sameCreationActor(scope, me) || !sameCreationOrg(scope, data) ||
      !sameCreationActor(scope, await reads.me(signal)) || signal.aborted)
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


type GroupCreationReview = { kind: "confirmed"; group: Group; org: OrgData } |
  { kind: "refreshed" | "missing" | "stale" | "unavailable" };

// A current roster can contain both the old and newly signed-in account.
// Check the live actor on both sides of the list read, not only its rows.
// The list refresh is a read-only recovery, never another creation.
export async function inspectCreatedGroup(scope: CreationScope, ack: Group | null, signal: AbortSignal,
  me: Reads["me"], refresh: () => Promise<OrgData | null>): Promise<GroupCreationReview> {
  const current = async () => !signal.aborted && sameCreationActor(scope, await me(signal)) && !signal.aborted;
  try {
    if (!await current()) return { kind: "stale" };
    const data = await refresh();
    if (!await current()) return { kind: "stale" };
    if (!data || !Array.isArray(data.groups)) return { kind: "unavailable" };
    if (!sameCreationOrg(scope, data)) return { kind: "stale" };
    if (!ack) return { kind: "refreshed" };
    const kind = ack.scope;
    if (kind !== "group" && kind !== "personal") return { kind: "missing" };
    const group = data.groups.find(row => row?.id === ack.id && row.created_by === ack.created_by &&
      matchesCreated(scope, ack.name, kind, row));
    return group ? { kind: "confirmed", group, org: data } : { kind: "missing" };
  } catch { return { kind: signal.aborted ? "stale" : "unavailable" }; }
}
