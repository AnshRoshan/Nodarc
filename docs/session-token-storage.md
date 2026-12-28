# Session token storage

New sessions send a randomly generated 256-bit opaque bearer in the existing
HttpOnly cookie. SQLite and the identity cache keep only its SHA-256 digest.
The server always hashes a presented cookie before performing a parameterized
lookup; a stolen stored digest cannot authenticate as the original session.
All existing expiration, revocation, membership and live-socket checks remain
in force. This is not a substitute for HTTPS or protecting the running host.

Migration 45 deliberately invalidates all existing sessions. Sign in again
after upgrading; account credentials and workspace data are unaffected. Stop
all older application instances before running the migration, and do not run
the older binary against this new schema. Older snapshots and disk pages can
still contain historical raw cookies; this migration neither erases those
copies nor transforms any existing backup. Keep backups protected. Portable
workspace or instance archives still exclude session credentials entirely.
