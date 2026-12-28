# Human team account invitations

Nodarc remains closed to public signup. Only the instance owner or an active
same-organization administrator may explicitly issue an invitation to one
preselected, normalized username in an existing organization. The account
created has ordinary `user` role; it does not acquire any group membership,
admin permission, owner privilege or existing-account reset. Organization seat
limits are checked at issuance and again atomically when redeemed. Admins can
continue creating accounts through the existing owner console.

Recipient acceptance is available from private invitation links; server-side
email delivery is not included. A manager UI may provide an explicit **copy invitation link** containing the one-time token
only in the URL fragment (for example `/#invite=<token>`); before making any
API request it must remove that fragment from the current history entry and
retain the token only in page memory. Never place the token in a query/path,
analytics, logs, room message, storage or clipboard by default. The manager
actively chooses whether and how to share the link privately. Use HTTPS for a
shared instance (private loopback is for development). The server does not
contact the invitee. Opening a link is not acceptance: the recipient must
explicitly confirm the target username/organization and set their own password.
The successful response creates no session; sign in normally afterward.

## Protocol

All endpoints use POST, same-origin JSON, `X-Cortex-Invite-Action: 1`, maximum
4 KiB body and no-store responses. Sensitive errors do not include submitted
values. The existing login credentials/cookie scheme is unchanged.

- `/api/org-invitations` uses a current manager session cookie, freshly checked
  with the role/organization under the access gate. Actions: `{action:"issue",
  org_id, username}` returns a management descriptor and the raw `token` once;
  `{action:"list", org_id}` returns current descriptors without tokens/hashes;
  `{action:"revoke", org_id, id}` removes that scoped invitation. The `id` is an
  independent random opaque management identifier, not a redeem credential.
  Duplicate pending usernames, existing usernames, exhausted seats and bounded
  pending quota are refused. No role or group fields can be supplied.
- `/api/accept-invitation` is capability-gated, not a signup endpoint. Action
  `{action:"preview", token}` shows only the invited username and org name/expiry;
  `{action:"redeem", token, name, password}` creates that one ordinary-member
  account if the invitation is still active. Display name must be nonempty and
  bounded, and password needs at least 12 characters and at most 72 UTF-8 bytes.
  No automatic session, welcome message or email is sent. A missing, revoked,
  expired, consumed or prior-boot token is unavailable. If an acknowledgement
  is lost, first check whether the chosen username/password signs in; do not
  automatically replay account creation or request a replacement link.

The random 256-bit token is represented only by its SHA-256 digest at rest.
Invitations expire within 24 hours and deliberately become invalid earlier if
the instance restarts, the issuer changes role or organization, the organization
is removed, the username is independently assigned, the manager revokes the
invitation, or an instance archive is restored. The process boot identifier
prevents a raw backup from resurrecting old invitation capabilities; the portable
archive excludes and clears transient invitation rows. This policy may require
an administrator to issue a new link after restart. Issuer logout alone does
not revoke an issued link; explicitly revoke it when it should no longer work.
Pending invitations are
bounded and expired rows are pruned. Cheap token checks precede bcrypt; parallel
redemptions are bounded, and account insertion, invitation consumption and the
configured audit entry commit in one SQLite transaction. Restored or reused
row IDs cannot revive an old capability. No raw token, token hash, password or
invitee display data is logged in invite audit entries.

## Recipient sign-up flow

Open the private link (`/#invite=<token>`) in a new tab on the trusted Nodarc
address. The browser captures and removes the invitation fragment synchronously
before importing the normal app. The recipient page does not call the session
endpoint or mount the workspace until the user explicitly exits it. Preview,
review the designated account and team, then confirm creation with a display
name and matching password. The password is never put in React state; the form
drops its values on dispatch, cancellation or page departure.

A created account still needs a separate, ordinary sign-in. If the browser is
already signed into another account, it remains signed into that account until
the user chooses to sign out. An interrupted or ambiguous redemption presents
the normal-sign-in recovery instruction, never an automatic retry.

`captureBrowserInvitationEntry` in `src/invitationClient.ts` owns the
transient controller outside React, so StrictMode subscription setup/cleanup
cannot repeat capture, lose the scrubbed token or replay a POST. Page departure
invalidates the local capability (including restoration from the back-forward
cache). A fragment restored while accepting is scrubbed and the old flow is not
reopened. No session is created, invitation sent, or link copied by the
recipient UI.

- A future manager UI may use `invitationShareFragment(token,
  "share-privately")` on an explicit private-share action with the freshly
  issued token. This helper returns only the local fragment; it never copies,
  sends or persists it. The manager chooses the trusted installation and the
  recipient. Management issue/list/revoke still use the existing API and
  require their own explicit authorized controls.
- Capture at browser bootstrap **before** rendering AuthGate, analytics or
  performing any API request. Only exact root-path, query-free
  `#invite=<64 lowercase hex>` links on HTTPS (or explicit HTTP loopback
  development) qualify. Invitation-shaped fragments are synchronously removed
  from the current history entry using `replaceState`; a malformed link,
  extra path/query, insecure origin or failed scrub yields no controller and
  no request. The module never extracts tokens from arbitrary URLs, paths or
  queries. A valid token is held only in transient private page memory,
  outside the public controller state, with bounded local lifetime.
- Call `preview()` on the recipient's explicit action. Only the designated
  username, organization name and expiry are admitted to the view; present
  them as text. A transient preview failure may be retried explicitly but
  opening or previewing never accepts an invitation.
- After the recipient reviews those exact details and chooses a display
  name and password, invoke
  `redeem(review, name, password, "confirm-invited-account")` on their explicit
  confirmation. The reviewed object must be the same current frozen preview.
  The controller validates server-aligned Unicode name/password limits,
  sends the password unchanged, and consumes its local token before the
  one attempt. Clear the form's password after dispatch/cancellation;
  never persist it or include it in telemetry. JavaScript strings cannot
  be securely zeroized, so references are dropped as soon as practical.
- This capability endpoint uses ordinary JSON, not the chat EPK envelope;
  HTTPS protects production transport. Requests have the required marker,
  fixed same-origin path, no cookies, no redirect following, no referrer and
  no cache. The successful response must confirm the exact invited username.
  It creates no client session; show the normal sign-in action separately.
  Server denials clear the local capability. Lost, malformed or interrupted
  acknowledgements are uncertain, not proof the account was not created;
  check by normal sign-in using the chosen credentials before requesting
  another link. No automatic login, redeem retry, replacement invitation or
  external communication.
- Supply a scope abort signal and exact live recipient-page guard, and
  dispose on leaving the flow/account/page. Cancel, detected expiry and stale
  responses cannot restart redemption or expose the token. Local abort after
  dispatch cannot retract a committed backend account. The server's expiry,
  issuer authority, seats and one-time checks remain authoritative.

Synthetic tests exercise capture/scrubbing, explicit preview/redeem, name and
password admission, one-shot outcomes, expiry and cancellation with fake APIs;
no real invitations, accounts, emails, credentials or sign-in were used.
Synthetic bootstrap tests additionally cover subscriber lifecycles, explicit
session navigation, uncertainty, scrub failure, and restored fragments. No real
invitation or user account has been used.
