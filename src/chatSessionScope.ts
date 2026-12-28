type ChatTarget = { kind: "group" } | { kind: "dm"; userId: number };

// DM identity is independent of the selected file workspace/group; org and
// authenticated viewer are part of every conversation's isolation boundary.
export function chatSessionKey(
  viewer: string,
  orgId: number | undefined,
  groupId: number | null,
  target: ChatTarget,
): string {
  return JSON.stringify([
    viewer,
    orgId ?? null,
    target.kind,
    target.kind === "group" ? groupId : target.userId,
  ]);
}

// Slow polls can overlap. Accept the newest *completed* read so a continuous
// stream of pending reads cannot starve a slow connection; never accept a
// snapshot older than one already rendered or a completed mutation.
export function createChatReadFence() {
  let started = 0;
  let known = 0;
  return {
    begin() {
      return ++started;
    },
    accept(read: number) {
      if (read <= known) return false;
      known = read;
      return true;
    },
    invalidate() {
      known = started;
    },
  };
}

// Resolve a conversation only from the current workspace roster. Selection IDs
// can outlive membership, org navigation or account changes.
export function resolvedChatTarget(
  orgId: number | null,
  groups: readonly { id: number; org_id: number }[],
  members: readonly { id: number }[],
  groupId: number | null,
  target: ChatTarget,
): string | null {
  if (orgId == null) return null;
  if (target.kind === "group") {
    return groups.some(g => g.id === groupId && g.org_id === orgId)
      ? `g:${groupId}` : null;
  }
  return members.some(m => m.id === target.userId) ? `dm:${target.userId}` : null;
}

export function chatAccessLost(error: unknown): boolean {
  const status = typeof error === "object" && error !== null && "status" in error
    ? error.status : undefined;
  return status === 401 || status === 403 || status === 404;
}

// A sidebar summary is not proof that the open conversation showed a message.
export function advanceVisibleRead(
  previous: Record<string, number>, key: string, id: number,
): Record<string, number> {
  if (!Number.isSafeInteger(id) || id <= (previous[key] ?? 0)) return previous;
  return { ...previous, [key]: id };
}
