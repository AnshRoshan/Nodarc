# Hand off a team's project

A workspace is a file project inside a Nodarc group. Its workspace-specific
manager is the account recorded as `workspace.created_by`. The group's owner
and authorized organization administrators/root retain their existing
independent management authority. Ordinary team editors are not automatically
workspace managers.

This backend-only operation allows a current manager to explicitly hand off
that project role to another already eligible teammate, without moving or
copying files, inviting accounts, disconnecting editors, or changing the
group's ownership or membership.

- `POST /api/workspaces/{id}/owner` uses the current authenticated session and
  the same explicit action marker as group ownership transfer,
  `X-Cortex-Membership-Action: 1`.
- Send `{"user_id":42,"expected_owner_id":17,"expected_group_id":8}` with the
  IDs reviewed in a fresh workspace detail. The expected current owner and
  group refuse a confirmation while either current value differs. This is a
  current-state compare-and-set, not a version or anti-replay token: if the
  project later returns to the same owner and group, those IDs can match
  again. Obtain a fresh confirmation for each handoff.
- The acting account must already have workspace management authority and
  current access. A shared-group target must already be enrolled in that
  group and assigned to its organization as a user or administrator. In an
  organization-scope group, an existing user or administrator assigned to the
  organization already has access. Root accounts, foreign accounts, new
  membership grants, and personal-workspace handoffs are not supported.
- Successful results are `{"ok":true}`. A stale owner/group, ineligible target,
  or self-transfer returns 409; unauthorized current access/management is
  refused. Missing/revoked sessions are rejected. Invalid or personal scope
  is rejected rather than silently converted. The write repeats live session,
  authority, destination scope, and target eligibility inside the atomic
  compare-and-set.
- On success only the workspace-specific management field changes. The old
  manager keeps their existing editor access if still eligible through the
  group; they lose the workspace-specific right to rename, delete, move, or
  merge it unless they independently qualify as a group/organization manager.
  File IDs, document IDs, project content, group roles, and live editor sessions
  are not changed. The new manager receives only the existing project
  management role; no implicit organization/group or content access is added.
- The neutral audit action records only the workspace ID and previous/new
  owner IDs with the acting account and organization. When audit recording
  is enabled, the ownership change and its audit record commit together;
  the instance's explicit audit-disable preference is respected.

No UI controls or automatic ownership reassignment are included in this
backend increment. A future UI should show the exact current project/group
and eligible existing target, ask for explicit confirmation, and refresh on
a conflict.
