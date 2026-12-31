# Unsent conversation text

A normal new-message text draft stays in memory while the current authenticated
workspace shell is open. Returning from the compact conversation list or
switching between available conversations restores only the text for that
exact viewer, organization and conversation, after a fresh authorized chat
read. Drafts are not stored in localStorage, browser files, or the server.
Closing or reloading the workspace discards them.

The conversation list marks an already available conversation with **Draft**
only while its ordinary new-message text is actually retained in this session.
This marker does not reveal text or reorder the list, change unread counts,
or make a conversation available. It disappears on submit, discard, oversized replacement, and observed access
or account changes. Text refused by the capacity limit has no marker.

The bank retains up to 16 drafts, each at most 8,000 UTF-8 bytes. If the limit
is reached, the composer warns that its current text will not be retained; it
does not evict another conversation's draft or resurrect a shorter obsolete
version. Discard text explicitly erases the current new-message draft.

Reply targets and edit changes are not retained. Entering an edit or reply
can keep an earlier ordinary draft; leaving does not restore a reply target,
a copied historic message, or an edited reply body. Explicitly cancelling a
reply turns its current text into a new-message draft. Attachments (including
pasted images) and staged voice notes remain in the current composer only.
They are not auto-uploaded or silently carried into a new visit.

Submitting a new message or reply removes the retained text before the
request is awaited. If acknowledgement is uncertain, the current visible
text may still be edited in that visit, but navigating away cannot restore a
possibly already-submitted message. Submitting an existing-message edit
does not erase a separate earlier new-message draft.

A previously used lease cannot write into a later visit. A roster exclusion,
recognized authorization denial, resolved account or org change, logout, or
workspace teardown clears the affected data (conservatively, all drafts on
an access-denied conversation). A revoked active composer uses the existing
conversation denial boundary; retry requires an accepted fresh read. No
attempt is made to infer a server-side revocation before it is observed.

If an ordinary group or direct message has no confirmed delivery response,
the composer keeps the current text and attachments visible, but blocks a
second send. **Refresh conversation** reads the same thread; it never posts.
A failed refresh leaves the composer locked. After refreshing, check whether
your message appeared before deciding to discard the draft or send again.
This is a duplicate-send guard for this visit, not a server delivery receipt.
