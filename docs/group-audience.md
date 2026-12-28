# Understand a group's current audience

Group membership and effective access are not the same thing. In Nodarc's
existing access model, an organization administrator can access personal and
restricted groups in their own organization even without an explicit member
row, and the instance owner has cross-organization administrative access.
Personal spaces therefore mean private from ordinary organization teammates,
not "only you" against administrators or the instance owner.

The read-only authenticated endpoint `GET /api/groups/{group_id}/audience`
explains the existing scope and the caller's own current capabilities without
exposing a directory of hidden groups or any additional account identities.

An authorized response looks like:

```json
{
  "audience": {
    "scope": "group",
    "effective_org_accounts": 4,
    "explicitly_enrolled_org_accounts": 3,
    "policy": {
      "organization_admins_can_access": true,
      "instance_owner_can_access": true
    },
    "viewer": {
      "reason": "shared_group_member",
      "can_manage_group": false,
      "can_manage_members": false,
      "can_transfer_group_ownership": false,
      "can_leave_group": true
    }
  }
}
```

- `effective_org_accounts` counts current same-organization user/admin accounts
  eligible under the existing scope; each account is counted once. It
  excludes every instance-owner account regardless of membership, without
  disclosing their identities or number. It is an access count, not a count of
  online people, sessions, past readers, or notification recipients.
- `explicitly_enrolled_org_accounts` counts current same-organization user/admin
  membership rows in a restricted shared group. It is null for personal and
  historical organization-wide groups, where explicit enrollment does not
  determine access. Foreign/stale enrollment and root rows cannot add to this
  count. Do not add the two counts: explicit members can also be administrators.
- The policy flags describe existing administrative access, not an extra
  account count. The viewer's reason is one of `instance_owner`,
  `organization_admin`, `organization_member`, `personal_owner`,
  `shared_group_owner` or `shared_group_member`. Management capabilities
  describe only the viewer's current group-level authority, not permission
  to operate in other groups, select an arbitrary target, or guarantee a
  successful future action. Group-level managers retain their existing rights
  independently of workspace-specific management.
- A valid session and the actual current group scope are required. Hidden and
  nonexistent groups both return 404 `{"audience":null}`. Invalid/expired
  sessions are rejected; concurrent revocation may yield the same unavailable
  response and never the audience data. Replies support Nodarc's encrypted
  response envelope and are not cached.
- The counts and viewer capabilities are calculated from one authorized
  SQLite snapshot. They are informational and may change as accounts,
  membership, or scope changes; they are not a guarantee about a future
  audience. The endpoint does not create, join, discover, grant access to,
  modify, or send invitations to any group.

Open a shared group's Members dialog to see the current audience beside its
membership controls, or choose Who can access… for a personal or
organization-wide group. The summary shows only the aggregate counts
above, the administrative access policy and the caller's own access reason.
The group information is refreshed while the dialog is visible, on return
to the tab, and after a membership change. Failed checks do not retain
old counts as current; access loss closes the selected group information.
This UI does not introduce a public group mode or change access policy.
