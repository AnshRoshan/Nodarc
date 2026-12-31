/** Shared viewed receipts are evidence of an observed incoming row, not an unread marker. */
export const MAX_VIEWED_BATCH = 32;
const MAX_ATTEMPTS = 1024;

export type ChatViewedCount = { message_id: number; reported_viewers: number };
export type ChatViewedPreference = { enabled: boolean; available: boolean };
export type ViewedRow = { id: number; email: string };
type Bounds = { top: number; right: number; bottom: number; left: number };

export function positiveViewedId(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}
export function receiptPreference(value: unknown): ChatViewedPreference | null {
  if (!value || typeof value !== "object" || !("enabled" in value) ||
      typeof value.enabled !== "boolean" || !("available" in value) ||
      typeof value.available !== "boolean" || (value.enabled && !value.available)) return null;
  return { enabled: value.enabled, available: value.available };
}
export function receiptCount(value: unknown, expectedId: number): ChatViewedCount | null {
  if (!positiveViewedId(expectedId) || !value || typeof value !== "object" ||
      !("message_id" in value) || value.message_id !== expectedId ||
      !("reported_viewers" in value) || typeof value.reported_viewers !== "number" ||
      !Number.isSafeInteger(value.reported_viewers) || value.reported_viewers < 0) return null;
  return { message_id: expectedId, reported_viewers: value.reported_viewers };
}
export function viewedCountLabel(count: ChatViewedCount, edited = false): string {
  return count.reported_viewers === 0
    ? "No reported views among people sharing receipts"
    : "Viewed by " + count.reported_viewers + " (among people who share receipts)" +
      (edited ? " · may include views before edits" : "");
}
export function groupViewedScope(kind: string, groupScope: unknown, id: unknown): number | null {
  return kind === "group" && (groupScope === "group" || groupScope === "org") && positiveViewedId(id) ? id : null;
}
export function incomingViewedIds(rows: readonly ViewedRow[], viewerEmail: string): Set<number> {
  if (!viewerEmail) return new Set();
  return new Set(rows.filter(row => positiveViewedId(row.id) && !!row.email && row.email !== viewerEmail).map(row => row.id));
}
export function ownViewedIds(rows: readonly ViewedRow[], viewerEmail: string): Set<number> {
  return new Set(rows.filter(row => positiveViewedId(row.id) && !!viewerEmail && row.email === viewerEmail).map(row => row.id));
}

/** Bounded deduplication per mounted conversation. Mark attempts before I/O:
 * an uncertain write is never automatically replayed. No persistent queue. */
export function createViewedAttemptBudget() {
  const attempted = new Set<number>();
  return {
    available(id: number) { return attempted.size < MAX_ATTEMPTS && positiveViewedId(id) && !attempted.has(id); },
    take(candidates: Iterable<number>, admitted: ReadonlySet<number>): number[] {
      const batch: number[] = [];
      for (const id of Array.from(candidates)) {
        if (batch.length >= MAX_VIEWED_BATCH || attempted.size >= MAX_ATTEMPTS) break;
        if (!positiveViewedId(id) || !admitted.has(id) || attempted.has(id)) continue;
        attempted.add(id);
        batch.push(id);
      }
      return batch;
    },
  };
}

/** Intersection of an individual rendered row, its scroll pane, and the
 * current viewport. Require substantially visible height and width; for a
 * very tall message use the available viewport height. Not proof of reading. */
export function viewedIntersection(row: Bounds, pane: Bounds, viewport: Bounds): Bounds | null {
  const valid = (r: Bounds) => [r.top, r.right, r.bottom, r.left].every(Number.isFinite) &&
    r.bottom > r.top && r.right > r.left;
  if (!valid(row) || !valid(pane) || !valid(viewport)) return null;
  const frame = {
    top: Math.max(pane.top, viewport.top), bottom: Math.min(pane.bottom, viewport.bottom),
    left: Math.max(pane.left, viewport.left), right: Math.min(pane.right, viewport.right),
  };
  if (!valid(frame)) return null;
  const overlap = {
    top: Math.max(row.top, frame.top), bottom: Math.min(row.bottom, frame.bottom),
    left: Math.max(row.left, frame.left), right: Math.min(row.right, frame.right),
  };
  if (!valid(overlap) ||
      overlap.bottom - overlap.top < Math.min(row.bottom - row.top, frame.bottom - frame.top) / 2 ||
      overlap.right - overlap.left < Math.min(row.right - row.left, frame.right - frame.left) / 2) return null;
  return overlap;
}
