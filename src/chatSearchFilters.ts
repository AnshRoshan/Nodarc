import type { ChatSearchHit } from "./chatSearchController";

// Local projection over admitted literal-search snapshots only. Author is the
// displayed label, not an identity; identical labels intentionally group.
export type FetchedMatchFilters = { sender: string; from: string; through: string };
export const EMPTY_MATCH_FILTERS: FetchedMatchFilters = { sender: "", from: "", through: "" };

export function searchAuthorLabel(hit: ChatSearchHit): string {
  return hit.author || "Member";
}

export function fetchedSenderLabels(hits: readonly ChatSearchHit[]): string[] {
  return Array.from(new Set(hits.map(searchAuthorLabel))).sort((a, b) => a.localeCompare(b));
}

function validDate(seconds: number): Date | null {
  if (!Number.isSafeInteger(seconds) || seconds < 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function searchTimestamp(seconds: number): { label: string; iso: string } | null {
  const date = validDate(seconds);
  if (!date) return null;
  return {
    label: date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" }),
    iso: date.toISOString(),
  };
}

// Calendar-day comparison uses local dates, not UTC or 24-hour intervals
// (a local day around a daylight-saving transition may be 23 or 25 hours).
function localDay(seconds: number): number | null {
  const date = validDate(seconds);
  return date ? date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate() : null;
}

function dateBound(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split("-").map(Number);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return y >= 1 && m >= 1 && m <= 12 && d >= 1 && d <= days[m - 1] ? y * 10000 + m * 100 + d : null;
}

export function filterFetchedMatches(hits: readonly ChatSearchHit[], filters: FetchedMatchFilters): {
  results: readonly ChatSearchHit[];
  error: string | null;
} {
  const from = filters.from ? dateBound(filters.from) : null;
  const through = filters.through ? dateBound(filters.through) : null;
  if ((filters.from && from === null) || (filters.through && through === null))
    return { results: [], error: "Enter valid calendar dates." };
  if (from !== null && through !== null && from > through)
    return { results: [], error: "The start date must be on or before the end date." };
  return {
    results: hits.filter(hit => {
      if (filters.sender && searchAuthorLabel(hit) !== filters.sender) return false;
      if (from === null && through === null) return true;
      const day = localDay(hit.created_at);
      return day !== null && (from === null || day >= from) && (through === null || day <= through);
    }),
    error: null,
  };
}
