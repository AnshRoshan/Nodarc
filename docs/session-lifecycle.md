# Session lifetime during collaboration

A text editor or whiteboard connection is bound to the exact browser login
that opened it. Server-side logout, password change (other logins), account
credential recovery, account deletion and password/session expiry are enforced
by fresh checks of that login. The socket checks before sending initial state
and rechecks while active or idle, independently of any other browser request.

The normal recheck interval is five seconds, with up to five seconds allowed
for a storage lookup. This is bounded revalidation, not an instantaneous
remote signal. An expired, missing or changed account scope, or inability to
confirm the login within that budget, closes that individual socket. The
existing presence cleanup still runs; the shared document, board and other
editors are not evicted by session logout. Data already delivered to a browser
cannot be taken back. Resource/membership changes retain their existing room
access checks and eviction behavior.

HTTP logout is acknowledged only after the session deletion succeeds (already
absent is also a successful logout). A storage failure returns a retryable
503 without clearing the cookie or claiming that revocation took effect. A
client should retry sign-out and surface the failure. The current web client's
logout helper does not yet check this status; this server increment does not
change the frontend. A previously authorized request may finish in flight;
this change does not introduce a global per-request transaction or change
scope/membership policy.


## Session issuance

A successful password and authenticator-code check can only issue a session
for the exact credential and organization/role state that was checked. The
server rechecks that snapshot atomically at insertion, including the encrypted
factor and whether it is enabled. A display name edit alone does not interrupt
login. Credential recovery or scope changes that finish before insertion deny a
stale login; changes that subsequently revoke sessions also cover the newly
inserted row. A stale snapshot requires a fresh sign-in attempt; it does not
count as a wrong password, return a cookie, or create a login audit entry. A
storage write failure returns a retryable 503 instead of a credential error.
The owner and ordinary-member session lifetimes and MFA challenge are unchanged.
