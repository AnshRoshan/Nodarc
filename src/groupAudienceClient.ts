// The audience endpoint returns an authorized, read-only snapshot. Keep only
// its aggregate fields and known reason; never retain extra account data.
import type { Group, GroupDetail, Me } from "./api";
import type { MembershipScope } from "./groupMembershipClient";

export const audienceReasons = {
  instance_owner: "You can access this group as an instance owner.",
  organization_admin: "You can access this group as an organization manager.",
  organization_member: "You can access this organization-wide group.",
  personal_owner: "You own this personal group.",
  shared_group_owner: "You own this shared group.",
  shared_group_member: "You are enrolled in this shared group.",
} as const;

export type GroupAudience = {
  scope: Group["scope"];
  effectiveOrgAccounts: number;
  enrolledOrgAccounts: number | null;
  administratorsCanAccess: boolean;
  instanceOwnerCanAccess: boolean;
  reason: keyof typeof audienceReasons;
};

function record(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseAudience(value: unknown, scope: Group["scope"], actorRole: string): GroupAudience {
  const data = record(record(value)?.audience);
  const policy = record(data?.policy);
  const viewer = record(data?.viewer);
  const effective = data?.effective_org_accounts;
  const enrolled = data?.explicitly_enrolled_org_accounts;
  const reason = viewer?.reason;
  const permitted = actorRole === "root" ? ["instance_owner"]
    : actorRole === "admin" ? ["organization_admin"]
    : actorRole !== "user" ? []
    : scope === "personal" ? ["personal_owner"]
    : scope === "org" ? ["organization_member"] : ["shared_group_owner", "shared_group_member"];
  if (!data || data.scope !== scope || !count(effective) ||
      (scope === "group" ? !count(enrolled) || enrolled > effective : enrolled !== null) ||
      typeof policy?.organization_admins_can_access !== "boolean" ||
      typeof policy?.instance_owner_can_access !== "boolean" ||
      typeof reason !== "string" || !permitted.includes(reason)) {
    throw new Error("Audience information could not be verified.");
  }
  return {
    scope, effectiveOrgAccounts: effective,
    enrolledOrgAccounts: scope === "group" ? enrolled as number : null,
    administratorsCanAccess: policy.organization_admins_can_access,
    instanceOwnerCanAccess: policy.instance_owner_can_access,
    reason: reason as keyof typeof audienceReasons,
  };
}

export class GroupAudienceUnavailable extends Error {
  readonly groupAccessLost: boolean;
  constructor(message: string, groupAccessLost = false) {
    super(message);
    this.groupAccessLost = groupAccessLost;
  }
}

export async function readGroupAudience(
  scope: MembershipScope,
  expectedScope: Group["scope"],
  signal: AbortSignal,
  send: typeof fetch = fetch,
): Promise<GroupAudience> {
  const get = async <T>(path: string, groupAccessLost: boolean) => {
    const response = await send(path, { signal, method: "GET", credentials: "same-origin", cache: "no-store", redirect: "error" });
    if ([401,403,404].includes(response.status)) throw new GroupAudienceUnavailable("Audience information is unavailable.", groupAccessLost);
    if (!response.ok) throw new Error("Audience information is unavailable.");
    return await response.json() as T;
  };
  const checkActor = async () => {
    const identity = await get<Me>("/api/me", false);
    if (identity.email !== scope.actorEmail || identity.role !== scope.actorRole) {
      throw new GroupAudienceUnavailable("The signed-in account changed.");
    }
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  };
  await checkActor();
  const path = `/api/groups/${scope.groupId}`;
  const [detail, result] = await Promise.all([
    get<GroupDetail>(path, true),
    get<unknown>(path + "/audience", true),
  ]);
  if (detail.group.id !== scope.groupId || detail.group.org_id !== scope.orgId ||
      detail.group.scope !== expectedScope) throw new GroupAudienceUnavailable("Group access is unavailable.", true);
  await checkActor();
  return parseAudience(result, expectedScope, scope.actorRole);
}
