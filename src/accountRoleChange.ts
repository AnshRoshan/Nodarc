import type { AdminUser, Me } from "./api";

export type AccountRole = "user" | "admin";
type ReviewedAccount = AdminUser & { role: AccountRole };
type Actor = { email: string; role: "root" | "admin"; id: number | null; orgId: number | null; orgName: string | null };
export type RoleChangeReview = { actor: Actor; target: ReviewedAccount; next: AccountRole };
type Inspection = { kind: "current"; role: AccountRole } | { kind: "stale" | "unavailable" };
type RoleOutcome = { kind: "saved" | "uncertain" | "stale" | "unavailable" };
const validRole = (v: unknown): v is AccountRole => v === "user" || v === "admin";
const positive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const matchesAccount = (a: AdminUser, b: AdminUser) => a.id === b.id && a.email === b.email &&
  a.name === b.name && a.org_id === b.org_id && a.org_name === b.org_name;

/** The existing authorized list is a review surface, never mutation authority. */
export function reviewRoleChange(me: Me, users: AdminUser[], target: AdminUser, next: string): RoleChangeReview | null {
  if (!validRole(target.role) || !validRole(next) || next === target.role || !positive(target.id) ||
      me.email === target.email || (me.role !== "root" && me.role !== "admin") ||
      !users.some(u => matchesAccount(target, u) && u.role === target.role)) return null;
  if (me.role === "root") {
    return { actor: { email: me.email, role: "root", id: null, orgId: null, orgName: null },
      target: { ...target, role: target.role }, next };
  }
  const own = users.find(u => u.email === me.email && u.role === "admin");
  if (!own || !positive(own.id) || !positive(own.org_id) || typeof own.org_name !== "string" ||
      target.id === own.id || target.org_id !== own.org_id || target.org_name !== own.org_name) return null;
  return { actor: { email: me.email, role: "admin", id: own.id, orgId: own.org_id, orgName: own.org_name },
    target: { ...target, role: target.role }, next };
}
export function sameRoleActor(review: RoleChangeReview, me: Me | null) {
  return !!me && me.email === review.actor.email && me.role === review.actor.role;
}

class ScopeLost extends Error {}
async function requestJson<T>(path: string, signal: AbortSignal, send: typeof fetch, body?: { role: AccountRole }): Promise<T> {
  if (signal.aborted) throw new ScopeLost();
  const response = await send(path, {
    credentials: "same-origin", mode: "same-origin", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", signal,
    ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  if ([401, 403, 404].includes(response.status)) throw new ScopeLost();
  if (!response.ok) throw new Error("Account role unavailable");
  return await response.json() as T;
}

export async function inspectRole(review: RoleChangeReview, signal: AbortSignal, send: typeof fetch = fetch): Promise<Inspection> {
  try {
    const first = await requestJson<Me>("/api/me", signal, send);
    if (!sameRoleActor(review, first)) return { kind: "stale" };
    const data = await requestJson<{ users: AdminUser[] }>("/api/admin/users", signal, send);
    if (!Array.isArray(data?.users)) return { kind: "unavailable" };
    const actor = review.actor;
    if (actor.role === "admin" && !data.users.some(u => u && u.id === actor.id &&
      u.email === actor.email && u.role === "admin" && u.org_id === actor.orgId && u.org_name === actor.orgName))
      return { kind: "stale" };
    const target = data.users.find(u => u && matchesAccount(u, review.target));
    if (!target || !validRole(target.role) ||
      (actor.role === "admin" && (target.org_id !== actor.orgId || target.id === actor.id)) ||
      target.email === actor.email) return { kind: "stale" };
    if (!sameRoleActor(review, await requestJson<Me>("/api/me", signal, send)) || signal.aborted) return { kind: "stale" };
    return { kind: "current", role: target.role };
  } catch (error) {
    return { kind: signal.aborted || error instanceof ScopeLost ? "stale" : "unavailable" };
  }
}

export async function changeAccountRole(review: RoleChangeReview, confirmed: boolean, signal: AbortSignal,
  send: typeof fetch = fetch): Promise<RoleOutcome> {
  if (!confirmed || !positive(review.target.id) || !validRole(review.next) || !validRole(review.target.role) ||
      review.target.role === review.next) return { kind: "stale" };
  const current = await inspectRole(review, signal, send);
  if (current.kind !== "current") return { kind: current.kind };
  if (signal.aborted || current.role !== review.target.role) return { kind: "stale" };
  try {
    const response = await requestJson<{ ok: boolean }>(`/api/admin/users/${review.target.id}`, signal, send, { role: review.next });
    if (signal.aborted) return { kind: "uncertain" };
    return { kind: response?.ok === true && Object.keys(response).length === 1 ? "saved" : "uncertain" };
  } catch {
    // A dispatched request may have committed despite a lost response. Never
    // automatically replay and never claim the current role proves this write.
    return { kind: "uncertain" };
  }
}
