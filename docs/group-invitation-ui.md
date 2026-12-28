# Group invitation controls: integration contract

The existing-account group invitation controls are mounted in Nodarc after
the backend migration and scoped membership dialog. The `GroupInvitationsPanel`
implements the shared manager/inbox functionality. It is not a new
account signup form, discovery feature, invitation delivery service or
automatic member grant.

For a group manager, the existing shared-group membership dialog shows the
panel only when its current authoritative `MembershipSnapshot.canManage`
is true and no direct membership action is under confirmation. It passes the
exact snapshot and scope: `kind: "manager"`, resolved group and organization
IDs, session email/role, and the snapshot's actor ID (null for instance
owner). The panel uses the existing `readMembership` helper for fresh
authorization and roster checks. Current members and non-ordinary accounts
are not invitation targets. A manager must review the target and explicitly
confirm the limited disclosure of the group's current name before issuing.
The server consumes old offers on group/member/authority changes. Direct
add/transfer/remove behavior remains unchanged.

For an ordinary signed-in member, open "Group invitations" from the workspace
rail or command palette. The inbox mounts only for the current account,
not root/admin or unresolved identities: `kind: "inbox"`,
current org ID, actor email/role and actual member ID. The inbox shows
only recipient-bound group labels and expiry metadata. It does not have a
group ID or pre-acceptance group content. Opening, listing, reviewing or
declining is not joining. Acceptance requires deliberate confirmation;
`onAccepted` reloads current memberships under the parent's existing
org/account epoch checks, without switching the active workspace or route
automatically. The server grants ordinary membership and consumes the
offer atomically.

Each mounted visit is keyed by the exact actor/group/organization incarnation
and unmounts on dialog close, lost scope and account change. Both panels clear
data and abort requests when the document is hidden or goes through page
restoration; a fresh explicit refresh is required. Every mutation rechecks
current authority and reviewed pending state; errors clear the stale list
and require refresh, never an automatic retry. The controls distinguish a
failed preflight (nothing was sent), an unconfirmed request (check before
retrying), and a saved decision whose follow-up access check failed. In
the last case, the old rows stay hidden and no membership callback runs
under an unverified account. An accepted user can reload their workspace. The backend remains the
authorization boundary.

There are no background sends, automatic joins, or notification badges for
unread invitations. A user deliberately refreshes the private list.
