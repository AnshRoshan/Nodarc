// A pin is a reference to a current, authorized group message. Requests never
// carry duplicate message content, recipients, attachments or access grants.
export type GroupPinScope = {
  groupId: number;
  orgId: number;
  groupScope: "group" | "org";
  actorEmail: string;
  actorRole: string;
  actorId: number | null;
};

export type GroupPin = {
  messageId: number;
  pinnedAt: number;
  excerpt: string;
  author: string;
  truncated: boolean;
};

export type GroupPins = { pins: GroupPin[]; canManage: boolean; limit: number };
export type PinIntent = { messageId: number; pin: boolean };
type Request = (path: string, options: {
  method: "GET" | "PUT" | "DELETE"; headers?: Record<string,string>; signal: AbortSignal;
}) => Promise<unknown>;
export type PinsTransport = { read: Request; pins: Request };

export class PinsUnavailable extends Error {}

function record(value: unknown): Record<string,unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value) ? value as Record<string,unknown> : null;
}
export function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function denied(error: unknown): boolean {
  const status = record(error)?.status;
  return error instanceof PinsUnavailable || status === 401 || status === 403 || status === 404;
}

export function parseGroupPins(raw: unknown): GroupPins {
  const data = record(raw);
  if (!data || data.limit !== 20 || typeof data.can_manage !== "boolean" ||
      !Array.isArray(data.pins) || data.pins.length > 20) throw new Error("Invalid pinned-message summary.");
  const seen = new Set<number>();
  let previous: GroupPin | undefined;
  const pins = data.pins.map(value => {
    const row = record(value);
    if (!row || !positiveId(row.message_id) || seen.has(row.message_id) ||
        !nonnegative(row.pinned_at) || typeof row.author !== "string" || Array.from(row.author).length > 80 ||
        typeof row.excerpt !== "string" || Array.from(row.excerpt).length > 160 ||
        typeof row.truncated !== "boolean") throw new Error("Invalid pinned-message summary.");
    if (previous && (row.pinned_at > previous.pinnedAt ||
        row.pinned_at === previous.pinnedAt && row.message_id >= previous.messageId)) throw new Error("Invalid pinned-message order.");
    seen.add(row.message_id);
    const pin = { messageId: row.message_id, pinnedAt: row.pinned_at,
      author: row.author, excerpt: row.excerpt, truncated: row.truncated };
    previous = pin;
    return pin;
  });
  return { pins, canManage: data.can_manage, limit: data.limit };
}

export async function readGroupPins(scope: GroupPinScope, signal: AbortSignal, transport: PinsTransport): Promise<GroupPins> {
  if (!positiveId(scope.groupId) || !positiveId(scope.orgId) ||
      (scope.groupScope !== "group" && scope.groupScope !== "org") ||
      (scope.actorRole === "root" ? scope.actorId !== null : !positiveId(scope.actorId)) ||
      !["root","admin","user"].includes(scope.actorRole)) throw new PinsUnavailable("Pinned messages are unavailable.");
  const check = () => {
    if (signal.aborted) throw new DOMException("Aborted","AbortError");
  };
  const identity = async () => {
    check();
    const user = record(await transport.read("/api/me", {method:"GET",signal}));
    if (user?.email !== scope.actorEmail || user?.role !== scope.actorRole) throw new PinsUnavailable("The signed-in account changed.");
    check();
  };
  try {
    await identity();
    const path = `/api/groups/${scope.groupId}`;
    const [details, data] = await Promise.all([
      transport.read(path,{method:"GET",signal}),
      transport.pins(path+"/pins",{method:"GET",signal}),
    ]);
    const detail = record(details);
    const group = record(detail?.group);
    if (group?.id !== scope.groupId || group?.org_id !== scope.orgId || group?.scope !== scope.groupScope) {
      throw new PinsUnavailable("Pinned messages are unavailable.");
    }
    const pins = parseGroupPins(data);
    const manager = scope.actorRole === "root" || scope.actorRole === "admin" || scope.actorId === group.created_by;
    if (pins.canManage !== manager) throw new Error("Group permissions changed. Refresh pins.");
    if (scope.actorRole === "user" && scope.groupScope === "group" &&
        (!Array.isArray(detail?.member_ids) || !detail.member_ids.includes(scope.actorId))) {
      throw new PinsUnavailable("Pinned messages are unavailable.");
    }
    await identity();
    return pins;
  } catch(error) {
    if (denied(error)) throw new PinsUnavailable("Pinned messages are unavailable.");
    throw error;
  }
}

export async function changeGroupPin(
  scope: GroupPinScope, intent: PinIntent, signal: AbortSignal,
  transport: PinsTransport, isCurrent: () => boolean,
): Promise<"changed"|"unchanged"> {
  if (!positiveId(intent.messageId) || typeof intent.pin !== "boolean") throw new Error("Choose a valid message.");
  const current = await readGroupPins(scope,signal,transport);
  if (signal.aborted || !isCurrent()) throw new DOMException("Aborted","AbortError");
  if (!current.canManage) throw new Error("Only current group managers may change pins.");
  const pinned = current.pins.some(row => row.messageId === intent.messageId);
  if (pinned === intent.pin) return "unchanged";
  if (intent.pin && current.pins.length >= current.limit) throw new Error("This group has reached its pin limit.");
  // No content and no automatic retry. A failed acknowledgement can follow a
  // successful mutation; the caller re-checks the list rather than replaying.
  const result = record(await transport.pins(`/api/groups/${scope.groupId}/pins/${intent.messageId}`, {
    method: intent.pin ? "PUT" : "DELETE",
    headers: { "X-Cortex-Pin-Action":"1" }, signal,
  }));
  if (result?.message_id !== intent.messageId || result?.pinned !== intent.pin ||
      typeof result?.changed !== "boolean") throw new Error("The pin change could not be confirmed.");
  return result.changed ? "changed" : "unchanged";
}
