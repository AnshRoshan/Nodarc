# Private resource location API

A document, file, or whiteboard can be referenced by its stable Nodarc
`doc_id` rather than by a workspace slug, name, path or numeric row ID. This
private resolver powers the explicit "Copy private file link" action and
authenticated opening flow. It never adds a public sharing mode or a new grant.

- The intended same-origin browser link is a fragment such as
  `#cortex-file=<doc_id>`, not a public capability URL. Use the original
  installation's origin, do not embed account information, a permission
  token, a filename, content, or an external URL. A link is not a grant.
- The authenticated client resolves an intentionally opened link with
  `POST /api/file-links/resolve` and body `{"doc_id":"<32-lowercase-hex>"}`.
  POST is read-only: the identifier stays out of the request URL and the
  existing encrypted request and reply envelopes are supported.
- A permitted result is
  `{"location":{"org_id":1,"group_id":2,"workspace_id":3,"file_id":4,"doc_id":"<id>"}}`.
  No content, path, user profile, role, or organization/group/workspace name is
  included. The receiver must still load the authorized workspace and match
  the returned document ID to the current file before opening it; never
  treat a numeric file ID by itself as proof of the original resource.
- A hidden, deleted, or unknown canonical resource returns the same 404
  `{"location":null}`; invalid identifier shapes return 400, missing/revoked
  sessions 401, and database failures remain errors. If revocation occurs
  after the preliminary session check but before the location query, the
  result may instead be the same unavailable response, never resource data.
  Responses are not cached. The locator checks a fresh current session and
  actual group membership.
  Root and same-organization admins have their existing workspace access; an
  ordinary member can resolve only their org-scope groups, their own personal
  groups, and shared groups in which they are currently enrolled.
- A rename or move retains the original document identity. A move to another
  scope does not preserve the old viewer's access. Copies and newly recreated
  files have their own IDs, so an old link does not silently open them.
  The current resource in a restored archive keeps its ID; a restore
  invalidates previous sessions and current restored permissions decide
  access. This is a location reference, not a version or content fingerprint.
- Normal file creation, upload, ZIP import and copy generate the canonical
  32-lowercase-hex IDs. Legacy archived noncanonical IDs remain unchanged;
  there is no normalization or fallback to a file name or numeric ID.
  Those files continue to open through existing workspace navigation.
- No external sharing, automatic file download, message sending, access
  expansion, new retention, or new storage is introduced.

## Standalone browser link client

`createFileLinkResolver` in `src/fileLinkClient.ts` binds the existing
encrypted, authenticated request path to this API. It returns only a guarded
location proposal; it does not add a copy/open control, perform navigation, or
read file content.

- `fileLinkFragment(scope, detail, fileId)` builds the relative local fragment
  only for the selected row in a fresh, authorized, current workspace
  snapshot. Both workspace and group must match the active scope and the
  stable identifier must be canonical and unambiguous. The caller owns the
  snapshot's freshness. No guessed IDs, filename fallback, clipboard action,
  or public share grant is created. The copy dialog explicitly combines the
  installation origin with that fragment after a fresh access check.
- `parseFileLinkFragment` accepts only the exact fragment from a deliberately
  opened same-origin context; full URLs, paths, query parameters, encoded or
  noncanonical identifiers, whitespace and extra fragment fields are rejected.
  It never follows a pasted URL.
- Instantiate a resolver with the current authenticated viewer, role, resolved
  organization/group/workspace and an incarnation guard and abort signal.
  Call `resolve(fragment)` only on explicit link opening. Request body contains
  only the canonical `doc_id`; invalid links make no request. A member/admin
  result must match the current organization; an authenticated root may
  receive an authorized cross-organization location proposal, never an
  automatic organization switch. Missing, hidden, denied, malformed, stale and
  failed resolutions all produce the same unavailable shape. No raw error or
  resource details are logged.
- A returned location has an `isCurrent()` guard. Check it immediately before
  the separate explicit navigation action. Any new resolve, cancel, logout or
  scope disposal invalidates the earlier proposal, even after a successful
  response. The caller must dispose synchronously at the scope transition. No
  returned location is a permission grant, and session membership can change
  after the API returns.
- To actually offer the file, perform an ordinary freshly authorized
  destination workspace load under its own navigation-incarnation guard.
  `matchLocatedFile(location, destination, detail)` checks the active
  organization, group, workspace, numeric file row and **exact** stable
  document ID. A link to a moved/deleted/copied/recreated row that no longer
  matches must be resolved explicitly again; never silently open another file
  based on an ID or filename alone. Root's organization switching remains
  an explicit caller action.

Synthetic tests cover canonical fragment/authorized snapshot construction,
fixed encrypted request path, uniform unavailability, stale result fencing
and fresh destination identity matching. The UI keeps the link and permission separate throughout.

## Copy and open in the workspace

- Right-click one file or board in the Explorer, or use the command palette
  with an open file, then choose **Copy private file link**. Choose **Prepare
  link** to verify the current file against a fresh session and workspace
  read. **Copy link** makes another fresh check before writing to the local
  clipboard. If the browser denies clipboard writing, the verified address
  remains selectable for manual copying. Nothing is copied or sent on open,
  preview or arrival alone.
- Open the copied root link in a browser tab on the same installation or use
  **Open private file link** in the Explorer/command palette. The root owner
  can also open links from the Organizations console. A direct root fragment
  is captured as dialog input before normal workspace slug updates; no lookup
  runs until **Resolve link**. Only the exact copied installation URL or
  canonical fragment is accepted. Pasted foreign URLs are never followed.
- A resolved result is still only a location proposal. **Open file** performs
  a fresh ordinary authorized organization/workspace read, confirms the
  current account and role before and after the reads, then checks the exact
  document ID and numeric file row. Only that verified snapshot is committed
  into a new current workspace visit. If anything changed, the link is simply
  unavailable; resolve again explicitly.
- Root may resolve a document in another organization. **Switch organization**
  explicitly changes to the verified destination organization and presents
  that private locator for another deliberate resolution and opening in the
  new scope. No silent organization switch or automatic file opening occurs
  across tenants. Close the dialog to abort an outstanding attempt; changes of
  account, organization or workspace invalidate its local proposals. A browser
  that is already signed in stays signed in as that account.

No actual file content, invitation, public URL, external account or live
installation is used by the synthetic tests.
