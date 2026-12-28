# Invite an existing account to a group

This API offers membership in a restricted group without granting it until the
recipient accepts. It does not create accounts, change the direct member
management API, send notifications, or deliver messages or email.

Send authenticated same-origin JSON to `POST /api/group-invitations` with
`X-Cortex-Membership-Action: 1`. The existing session cookie identifies the
actor. No invitation or session token goes in a URL. Responses are not cached.

| Action | Body fields besides `action` | Result |
| --- | --- | --- |
| `issue` | `group_id`, `recipient_id` | A manager gets an opaque ID (201). Recipient must be an ordinary account in that organization without membership. |
| `outbox` | `group_id` | Current authorized managers can see the outstanding IDs, recipient IDs and timestamps for that group. |
| `revoke` | `group_id`, `id` | Cancel a current offer. |
| `inbox` | none | Only this recipient's currently valid offers: ID, group name, creation and expiry. No roster, group content or other invitations. |
| `accept` | `id` | Explicitly join as a member; consume the offer in the same transaction. |
| `decline` | `id` | Discard the offer without joining. |

Issuing an offer deliberately discloses **that group's current name** (bounded display label) to the
one named recipient so they can decide whether to join. It reveals no group
ID, roster or content. A future manager UI must explain this limited
disclosure before the manager confirms an invitation. There is no group or
recipient discovery endpoint. Labels longer than 160 Unicode characters are abbreviated with an ellipsis.

The opaque ID is **not** a bearer credential. Reading an inbox or learning
another person's ID never grants access. The group owner must still belong to
the group; the organization admin or instance owner can also manage offers.
A group can have 64 active offers, a recipient up to 20, and a group/recipient
pair one. Offers expire after 72 hours, or sooner on a group ownership/scope,
issuer/recipient authority or membership change. New process boots and portable
restores invalidate old offers; the data is intentionally not backed up in a
portable export. No client should automatically retry an uncertain mutation:
refresh the appropriate list or current memberships first.

This is server functionality. It does not add invitation screens.
