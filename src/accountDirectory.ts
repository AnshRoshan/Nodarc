import type { AdminUser } from "./api";

export type AccountDirectoryFilter = {
  query: string;
  role: "all" | "user" | "admin";
  organization: "all" | "unassigned" | number;
};
export const EMPTY_ACCOUNT_FILTER: AccountDirectoryFilter = { query: "", role: "all", organization: "all" };

/** Work only with the already-authorized rows. Preserve their original order
 * and identity so filtering never changes the account bound to a row action. */
export function filterAccountDirectory<T extends AdminUser>(rows: readonly T[], filter: AccountDirectoryFilter): T[] {
  const needle = filter.query.trim().toLowerCase();
  return rows.filter(row => {
    if (filter.role !== "all" && row.role !== filter.role) return false;
    if (filter.organization === "unassigned" && row.org_id !== null) return false;
    if (typeof filter.organization === "number" && row.org_id !== filter.organization) return false;
    return !needle || row.email.toLowerCase().includes(needle) || row.name.toLowerCase().includes(needle);
  });
}
