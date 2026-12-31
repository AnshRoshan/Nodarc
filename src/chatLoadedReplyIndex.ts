import { replyParentId } from "./chatReplySender.ts";

// A bounded presentation of the current authorized loaded snapshot only.
// No bodies, emails, copied parent metadata, remote lookups or unseen edges.
export const LOADED_REPLY_LIMIT = 50;
export type LoadedReplyRow = {
  id: number;
  parent: number | null;
  author: string;
  createdAt: number;
  directReplies: number;
};
export type LoadedReplyBranch = {
  root: number;
  newest: number;
  count: number;
  rows: readonly LoadedReplyRow[];
};
export type LoadedReplyTarget = { root: number; id: number; parent: number | null };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function loadedReplyBranches(messages: readonly unknown[]): { branches: readonly LoadedReplyBranch[]; total: number } {
  const unique = new Map<number, Record<string, unknown>>();
  const duplicates = new Set<number>();
  for (const raw of messages) {
    if (!record(raw) || !positive(raw.id)) continue;
    if (unique.has(raw.id) || duplicates.has(raw.id)) {
      unique.delete(raw.id); duplicates.add(raw.id);
    } else unique.set(raw.id, raw);
  }
  const rows = new Map<number, LoadedReplyRow>();
  const roots = new Map<number, number>();
  const byRoot = new Map<number, LoadedReplyBranch & { rows: LoadedReplyRow[] }>();
  const ordered = Array.from(unique.keys()).sort((a, b) => a - b);
  for (const id of ordered) {
    const raw = unique.get(id)!;
    if (typeof raw.author !== "string" || typeof raw.created_at !== "number" ||
        !Number.isSafeInteger(raw.created_at) || raw.created_at < 0) continue;
    const candidate = replyParentId(raw);
    const parent = candidate !== null && rows.has(candidate) ? candidate : null;
    const root = parent === null ? id : roots.get(parent)!;
    const row: LoadedReplyRow = { id, parent, author: Array.from(raw.author).slice(0,160).join("") || "Member",
      createdAt:raw.created_at, directReplies:0 };
    rows.set(id,row); roots.set(id,root);
    if (parent !== null) rows.get(parent)!.directReplies++;
    let branch = byRoot.get(root);
    if (!branch) {
      branch = { root, newest:id, count:0, rows:[] }; byRoot.set(root,branch);
    }
    branch.count++; branch.newest = id;
    // Chronological ID order means a retained reply's loaded parent is also
    // retained. Count all loaded rows without growing the branch view.
    if (branch.rows.length < LOADED_REPLY_LIMIT) branch.rows.push(row);
  }
  const branches = Array.from(byRoot.values()).filter(branch => branch.count > 1)
    .sort((a,b) => b.newest - a.newest);
  return { branches:branches.slice(0,LOADED_REPLY_LIMIT), total:branches.length };
}

/** A previous menu selection is not authority. Re-check the branch and edge,
 * and locate exactly one row in this session's rendered timeline. */
export function loadedReplyTargetRow(timeline: HTMLElement | null, messages: readonly unknown[], target: LoadedReplyTarget): HTMLElement | null {
  if (!timeline || !positive(target.root) || !positive(target.id) ||
      (target.parent !== null && (!positive(target.parent) || target.parent >= target.id))) return null;
  const branch = loadedReplyBranches(messages).branches.find(candidate => candidate.root === target.root);
  if (!branch?.rows.some(row => row.id === target.id && row.parent === target.parent)) return null;
  const nodes = timeline.querySelectorAll<HTMLElement>(`[data-chat-row="${target.id}"]`);
  return nodes.length === 1 ? nodes[0] : null;
}
