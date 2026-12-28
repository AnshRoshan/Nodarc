import type { Group, Member, Workspace } from "./api";

/** A personal group's visible label is always Personal, not its stored name. */
export function groupLabel(group: Pick<Group, "scope" | "name">): string {
  return group.scope === "personal" ? "Personal" : group.name;
}

export function groupChoices(
  groups: Group[],
  workspaces: Workspace[],
  members: Member[],
  myId: number | undefined,
  query: string,
) {
  const term = query.trim().toLowerCase();
  const owners = new Map(members.map((m) => [m.id, m.name?.trim()]));
  const counts = new Map<number, number>();
  for (const w of workspaces)
    counts.set(w.group_id, 1 + (counts.get(w.group_id) ?? 0));
  return groups
    .map((group) => {
      const label = groupLabel(group);
      const name = owners.get(group.created_by);
      // Names disambiguate rooms but login addresses aren't switcher labels.
      const owner =
        name && !name.includes("@") ? name : `Member #${group.created_by}`;
      const personal = group.scope === "personal";
      const count = counts.get(group.id) ?? 0;
      const people = group.member_count ?? 0;
      const detail = personal
        ? `Owned by ${group.created_by === myId ? "you" : owner} · Org admins and the instance owner can access`
        : `${people} ${people === 1 ? "member" : "members"} · ${count} ${count === 1 ? "project" : "projects"} · by ${owner}`;
      return { group, label, detail, personal };
    })
    .filter(
      ({ label, detail }) =>
        label.toLowerCase().includes(term) ||
        detail.toLowerCase().includes(term),
    )
    .sort((a, b) => Number(b.personal) - Number(a.personal));
}

export function workspaceChoices(
  workspaces: Workspace[],
  groupId: number | null,
  query: string,
) {
  const term = query.trim().toLowerCase();
  // Search within the selected room rather than revealing other rooms' names.
  const scoped = workspaces.filter((w) => w.group_id === groupId);
  return {
    total: scoped.length,
    visible: scoped.filter((w) => w.name.toLowerCase().includes(term)),
  };
}
