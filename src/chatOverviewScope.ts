import type { ChatOverview } from "./api";

export type ReadMarkers = Record<string, number>;
export type ChatNotificationTarget =
  | { kind: "group"; groupId: number }
  | { kind: "dm"; userId: number };

// Store read positions separately for each viewer and org. Old shared markers
// cannot prove that the newly signed-in person read any of those messages.
export function chatReadStorageKey(viewer: string, org: number | null) {
  return "cortex-chat-read-v2:" + JSON.stringify([viewer, org]);
}

export function overviewThreads(overview: ChatOverview) {
  return [
    ...overview.gss.map((s) => ({
      key: `g:${s.group_id}`,
      target: { kind: "group", groupId: s.group_id } as const,
      summary: s,
    })),
    ...overview.dms.map((s) => ({
      key: `dm:${s.peer_id}`,
      target: { kind: "dm", userId: s.peer_id } as const,
      summary: s,
    })),
  ];
}

// A selected conversation (e.g. behind the phone's list) is not necessarily
// open. Even an open conversation must not hide a newer, unread notification.
export function viewedOverviewKey(overview: ChatOverview | null, openKey: string | null, read: ReadMarkers) {
  if (!overview || !openKey) return null;
  const thread = overviewThreads(overview).find(({ key }) => key === openKey);
  return thread && thread.summary.last_id > 0 && (read[openKey] ?? 0) >= thread.summary.last_id ? openKey : null;
}

// gs is an unkeyed, optional singleton for whichever group a request chose.
// Never reinterpret it using current selection; gss already has every group.
export function applyReadMarkers(
  overview: ChatOverview,
  read: ReadMarkers,
): ChatOverview {
  return {
    gs: null,
    gss: overview.gss.map((s) =>
      (read[`g:${s.group_id}`] ?? 0) >= s.last_id ? { ...s, unread: 0 } : s,
    ),
    dms: overview.dms.map((s) =>
      (read[`dm:${s.peer_id}`] ?? 0) >= s.last_id ? { ...s, unread: 0 } : s,
    ),
  };
}

export function seedReadMarkers(
  overview: ChatOverview,
  prev: ReadMarkers,
): ReadMarkers {
  const next = { ...prev };
  for (const { key, summary } of overviewThreads(overview)) {
    if (next[key] == null) next[key] = summary.last_id;
  }
  return next;
}

// The latest accepted workspace roster is an additional privacy boundary.
// Canonical ordering avoids restarting the poll on unrelated roster edits.
export function chatOverviewRosterKey(org: number | null,
  groups: readonly { id: number; org_id: number }[], members: readonly { id: number }[]) {
  return JSON.stringify([
    org == null ? [] : Array.from(new Set(groups.filter(g => g.org_id === org).map(g => g.id))).sort((a,b) => a-b),
    org == null ? [] : Array.from(new Set(members.map(m => m.id))).sort((a,b) => a-b),
  ]);
}

export function projectChatOverview(overview: ChatOverview, groups: ReadonlySet<number>, peers: ReadonlySet<number>): ChatOverview {
  const gss = overview.gss.filter(g => groups.has(g.group_id));
  const dms = overview.dms.filter(d => peers.has(d.peer_id));
  return overview.gs == null && gss.length === overview.gss.length && dms.length === overview.dms.length
    ? overview : { gs: null, gss, dms };
}

type InboxEntry = { id: string; threadKey: string; messageId: number };
export type NotificationLedger<T extends InboxEntry> = { events: T[]; seen: ReadMarkers };

export function emptyNotificationLedger<T extends InboxEntry>(): NotificationLedger<T> {
  return { events: [], seen: {} };
}

// Derive visibility from the current admitted overview even before React
// commits a ledger update. A revoked or already-read thread cannot flash an
// old notification, and a deleted tail cannot leave its later preview open.
export function visibleInboxEvents<T extends InboxEntry>(events: T[],
  overview: ChatOverview | null, viewingKey: string | null): T[] {
  const active = new Map(overview ? overviewThreads(overview).map(t => [t.key, t.summary]) : []);
  return events.filter(e => {
    const thread = active.get(e.threadKey);
    return !!thread && e.threadKey !== viewingKey && thread.unread > 0 && e.messageId <= thread.last_id;
  });
}

// A single high-water mark per current conversation bounds deduplication
// independently of message volume. Advance before read/viewing/self filters.
export function advanceNotificationLedger<T extends InboxEntry>(prior: NotificationLedger<T>,
  overview: ChatOverview | null, viewingKey: string | null,
  create: (thread: ReturnType<typeof overviewThreads>[number]) => T | null): NotificationLedger<T> {
  if (!overview) return emptyNotificationLedger<T>();
  const seen: ReadMarkers = {};
  const added: T[] = [];
  for (const thread of overviewThreads(overview)) {
    const { key, summary } = thread;
    const id = summary.last_id;
    if (!Number.isSafeInteger(id) || id < 0) continue;
    const prev = prior.seen[key] ?? 0;
    seen[key] = Math.max(id, prev);
    if (id <= prev || summary.unread <= 0 || key === viewingKey) continue;
    const event = create(thread);
    if (event) added.push(event);
  }
  return { events: [...added, ...visibleInboxEvents(prior.events, overview, viewingKey)].slice(0, 50), seen };
}
