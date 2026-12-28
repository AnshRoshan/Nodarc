# Manage new-account invitations

Organization administrators can open Settings → Org members. The instance
owner can open Accounts and explicitly select an organization. These are
**new account** invitations for ordinary members, not invitations to
existing-account group membership. The existing direct provisioning controls
remain unchanged. The owner can select one organization at a time; an org
admin's target is the current server-resolved own organization.

Refresh pending invitations before making a change. Creating a link requires
HTTPS or HTTP loopback development, a designated login username and an
explicit Create action. Only the freshly issued link can be copied. It is held
only in transient component/controller memory, never placed in DOM text,
console, local/session storage, URL, or a share link's query string. Copying
requires an explicit private-copy action and a fresh list/authority check.
A successful copy drops the application's reference. Clipboard delivery and
any subsequent sharing remain the manager's responsibility; the application
cannot retract the clipboard. Discarding a local link does not revoke the
server invitation; use the explicit revoke confirmation and issue another if
necessary.

The server enforces same-org admin or instance-owner authority, existing
username conflicts, one-time use, pending limits and seat limits. It returns
only management metadata on list, not token/digest. The management client
uses same-origin authenticated JSON with `X-Cortex-Invite-Action: 1`.
It fences operations by the mounted, visible actor/organization incarnation
and rechecks the current manager and target with existing account endpoints
before operations and exposing results. Navigation, account/org selection
changes, loss of visibility and page restoration discard all pending private
link state. Errors clear the local link/list and require an explicit refresh
before another mutation. A rejected or uncertain mutation is never retried
automatically. These local checks support safe UX; the backend remains the
authorization boundary.

The manager must copy and share the link privately with the intended person.
The recipient chooses their own password and confirms account creation;
there is no automatic contact, email, or sign-in.
