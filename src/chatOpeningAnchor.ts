// Presentation only: the existing accepted read position and overview provide
// a conservative boundary for the first successfully loaded live window.
export type OpeningReadBoundary = { readThrough: number; latest: number };

export function openingReadBoundary(
  readThrough: number | undefined,
  summary: { last_id: number; unread: number } | null | undefined,
): OpeningReadBoundary | null {
  if (!summary || typeof readThrough !== "number" ||
      !Number.isSafeInteger(readThrough) || readThrough < 0 ||
      !Number.isSafeInteger(summary.last_id) || summary.last_id <= readThrough ||
      !Number.isSafeInteger(summary.unread) || summary.unread <= 0) return null;
  return { readThrough, latest: summary.last_id };
}

export function firstNewLoadedMessage(
  boundary: OpeningReadBoundary | null | undefined,
  rows: readonly { id: number; email: string }[],
  viewerEmail: string,
): number | null {
  // An overview tail that has not arrived, has been deleted or has rotated
  // out of the fresh window is not a reliable opening boundary.
  if (!boundary || !rows.some(row => row.id === boundary.latest)) return null;
  return rows.find(row => Number.isSafeInteger(row.id) &&
    row.id > boundary.readThrough && row.id <= boundary.latest &&
    typeof row.email === "string" && row.email.length > 0 && row.email !== viewerEmail)?.id ?? null;
}
