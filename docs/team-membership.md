# Shared group membership and ownership

Nodarc is invite-only: an organization administrator or instance owner
provisions accounts. An existing account from the group's organization can be
added to a shared group by its owner or an authorized organization manager.
A private group remains visible to enrolled members, same-organization
administrators and the instance owner under Nodarc's existing access rules.

## Hand off a shared group

An existing group owner, same-organization admin, or the instance owner can
explicitly transfer group ownership to a **currently enrolled account in that
group's organization**. Confirm the current and new owner. Personal groups
cannot be handed off; transferring a group does not add an account or move it
between organizations.

The prior owner keeps their existing membership and loses group-owner
management rights unless independently authorized (for example, an org admin).
An account owning a shared group must hand it off before the account can move
to a different organization. If an older installation already has a group
owned by someone who moved away, an authorized organization admin or the
instance owner can hand it off to an eligible current member.
Existing workspace creator rights are unchanged. An ordinary member can
explicitly leave a shared group; an owner must hand it off first. Organization
admins and the instance owner retain their independent organization access and
cannot use leaving a group to revoke that authority. Leaving disconnects the
room's live editors, saves outstanding document changes, removes membership
and prevents re-entry unless an authorized manager adds the account again.

## API

Use the human's authenticated session:

- `POST /api/groups/{group_id}/owner` with
  `X-Cortex-Membership-Action: 1` and JSON
  `{"user_id": new_owner_id, "expected_owner_id": current_owner_id}`.
- `POST /api/groups/{group_id}/leave` with
  `X-Cortex-Membership-Action: 1`, no request body.

Both return `{"ok":true}` on success. A stale confirm, ineligible target or
disallowed leave returns 409; refresh the room before trying again. The server
freshly rechecks the session and group rights after acquiring its access gate.
