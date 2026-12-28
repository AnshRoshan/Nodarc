import type { MembershipScope } from "./groupMembershipClient";
import type { Me } from "./api";

export const GROUP_PURPOSE_MAX_BYTES = 280;
export type GroupPurposeScope = MembershipScope & { groupScope: "org" | "group" };
export type GroupPurpose = {
  group_id: number;
  org_id: number;
  scope: "org" | "group";
  purpose: string;
  can_manage: boolean;
};
export class GroupPurposeUnavailable extends Error {}
export class GroupPurposeConflict extends Error {}
export class GroupPurposeUnconfirmed extends Error {}

export function validGroupPurpose(value: string): boolean {
  return new TextEncoder().encode(value).length <= GROUP_PURPOSE_MAX_BYTES &&
    (value === "" || value.trim().length > 0) && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value);
}

function active(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
}
async function request(path: string, init: RequestInit, send: typeof fetch) {
  return send(path, {
    ...init, credentials: "same-origin", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
  });
}
async function verifyActor(scope: GroupPurposeScope, signal: AbortSignal, send: typeof fetch) {
  active(signal);
  const res = await request("/api/me", { signal }, send);
  if (!res.ok) throw new GroupPurposeUnavailable("Group purpose is unavailable.");
  const identity = await res.json() as Me;
  active(signal);
  if (identity.email !== scope.actorEmail || identity.role !== scope.actorRole) {
    throw new GroupPurposeUnavailable("Group purpose is unavailable.");
  }
}
function parse(scope: GroupPurposeScope, value: unknown): GroupPurpose {
  const row = value as Partial<GroupPurpose> | null;
  if (!row || row.group_id !== scope.groupId || row.org_id !== scope.orgId ||
      row.scope !== scope.groupScope || typeof row.purpose !== "string" ||
      !validGroupPurpose(row.purpose) || typeof row.can_manage !== "boolean") {
    throw new GroupPurposeUnavailable("Group purpose is unavailable.");
  }
  // Keep only the permitted, scoped fields.
  return {group_id:row.group_id,org_id:row.org_id,scope:row.scope,purpose:row.purpose,can_manage:row.can_manage};
}
const path = (scope: GroupPurposeScope) => `/api/groups/${scope.groupId}/purpose`;

export async function readGroupPurpose(
  scope: GroupPurposeScope, signal: AbortSignal, send: typeof fetch = fetch,
): Promise<GroupPurpose> {
  await verifyActor(scope, signal, send);
  const res = await request(path(scope), { signal }, send);
  if (!res.ok) throw new GroupPurposeUnavailable("Group purpose is unavailable.");
  const purpose = parse(scope, await res.json());
  await verifyActor(scope, signal, send);
  return purpose;
}

export async function saveGroupPurpose(
  scope: GroupPurposeScope, reviewed: GroupPurpose, purpose: string,
  signal: AbortSignal, send: typeof fetch = fetch,
): Promise<GroupPurpose> {
  if (!parse(scope, reviewed).can_manage || !validGroupPurpose(purpose) || purpose === reviewed.purpose) {
    throw new GroupPurposeUnavailable("Review the current purpose before saving.");
  }
  const current = await readGroupPurpose(scope, signal, send);
  if (!current.can_manage || current.purpose !== reviewed.purpose) {
    throw new GroupPurposeConflict("Purpose changed. Review the current value before saving.");
  }
  active(signal);
  // The server compares exactly the reviewed value under its existing scoped
  // authority gate. A lost response is not authority to replay a write.
  try {
    const res = await request(path(scope), {
      method:"PUT", signal, headers:{"Content-Type":"application/json","X-Cortex-Purpose-Action":"1"},
      body:JSON.stringify({expected:reviewed.purpose,purpose}),
    },send);
    if (res.status === 409) throw new GroupPurposeConflict("Purpose changed. Review the current value before saving.");
    if (!res.ok) throw new Error("Purpose write not confirmed");
    const saved = parse(scope, await res.json());
    if (saved.purpose !== purpose || !saved.can_manage) throw new Error("Unexpected receipt");
    await verifyActor(scope, signal, send);
    return saved;
  } catch (error) {
    if (error instanceof GroupPurposeConflict) throw error;
    throw new GroupPurposeUnconfirmed("Purpose change not confirmed. Refresh to review the current value; nothing was retried.");
  }
}
