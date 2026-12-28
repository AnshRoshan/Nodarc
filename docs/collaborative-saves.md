# Saving a shared board or sheet

Binary autosaves keep the existing raw `PUT /api/files/{id}/blob` format.
Send the revision from the file read in `X-Cortex-Revision`. A successful
response includes the new revision. On a conflict (409), fetch the current
revision and reconcile instead of overwriting a collaborator's changes.

Each save allows at most 32 MiB of actual body bytes, including when the
request has no Content-Length. A larger body receives 413 without replacing
the file. This is a per-request limit, not an aggregate memory guarantee.
Existing organization growth quotas still apply. Plain text stays on its
existing editor routes.

Nodarc verifies the current session and access to the file before receiving
the body, then checks the same actor and resource again before storing it.
Slow request bodies do not hold the workspace access gate. The revision and
session are checked in the final database write. A detached upload cannot
follow a file into a different current workspace or group. As with existing
object-backed writes, an object staged before an unsuccessful database update
can be unreferenced until maintenance; it is not a new visible file revision.
