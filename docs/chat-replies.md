# Native message reply API

An ordinary group or direct message can explicitly reply to one earlier
message in the same conversation. This is a parent association, not a copy
of the parent's body, profile, or attachments, and it does not create a new
channel/thread or an additional notification mechanism. Plain send still
works exactly as before.

Send an authenticated same-origin POST with `x-cortex-reply-action: 1` and
the JSON body (or the existing chat encryption envelope with
`x-cortex-epk`). The raw request has a 32 KiB limit; the trimmed message
text uses the normal 8000 UTF-8 byte limit.

- `/api/chat-replies/groups/123`
- `/api/chat-replies/dms/456`

Example: `{"parent_id":800,"body":"I agree with this decision."}`. A root DM
request must also include its organization in the body; non-root requests
cannot specify a different organization. The route's conversation type and
ID interpret the parent ID; group and DM ID spaces are distinct. Both
participants may reply in either direction in an authorized direct pair.
A missing, deleted or other-conversation parent receives the same 404 and
does not leave a child message behind.

The result contains `message_id` for the new ordinary child and `reply_to`
for its parent. Live and paginated history message responses carry optional
`reply_to` only when the relationship still exists in that conversation.
A client can resolve the ID using already authorized chat/history, but must
never fetch or cache the parent from another conversation. No stored quote
or copied identity is included. A message's body can be edited without
changing its parent. Deleting either endpoint or clearing the conversation
removes the relationship; the surviving child keeps its own text and no
longer has a `reply_to` value.

Migration 42 adds two relationship tables with strict same-conversation
constraints and cascading cleanup. Whole-instance and organization archives
carry these relationships. Export format v3 is used only when there are
reply links, so an older importer rejects rather than silently losing them.
Version 1 and 2 archives still restore without links; v3 requires both
reply tables and the existing poll tables, and corrupt, dangling or foreign
relationships refuse the restore transaction.

Use **Reply** on a displayed group or direct message, write in the normal
composer, and choose **Send reply**. The reply references a message, not a new
channel. Selecting its parent reference scrolls to the original if that row is
already loaded. No parent message is fetched or copied automatically.

## Standalone explicit reply sender

`createChatReplySender` in `src/chatReplyClient.ts` binds the existing
encrypted authenticated POST to a one-shot reply selection. It does not
add a composer button, send a real message by itself, or change plain chat.

- Create one sender for the exact authenticated, keyed conversation
  incarnation and supply its live scope guard and abort signal. Use
  `selectParent(id, source)` on an explicit user selection, where the source
  is the same scope object and the already admitted **same-conversation**
  live/history message IDs. The returned token stores only the parent ID,
  not its text, author, attachments or identity. Re-selecting invalidates
  older tokens; parent resolution must not query another conversation.
- Only an explicit Send action calls `send(token, text, source)`. The
  parent must still be in the current admitted source; the server again
  authorizes it atomically. The sender trims ordinary text, checks the
  8000 UTF-8 byte and encrypted wire limits, and sends only the parent ID,
  new content and (for DMs) resolved organization. The selection token is
  consumed before the POST; concurrent or repeated sends do not replay it.
- A valid acknowledgement must return the exact parent and a new positive
  child ID. Check its `isCurrent()` guard before any success update and use
  the existing scoped live-read refresh, not a fabricated parent quote or
  optimistic copied body. A definite invalid/denied/missing-parent response
  reports no send. A transport failure, malformed success, or abort after
  dispatch does not prove the mutation failed: the sender reports uncertain
  delivery, drops its token, and refuses further selection. Refresh the
  original conversation and deliberately create a new sender only after
  deciding whether another send is appropriate. No automatic retry, plain
  message fallback or local undo is attempted.
- Cancel/dispose ends local permission to continue, and aborts pending
  transport on conversation/account/organization changes, but cannot retract
  a write already committed by the server. `replyParentId(row)` validates
  only the optional numeric relation from an authorized result. The rendered conversation preserves `reply_to` in its typed live/history projection,
  compares relation changes in the live snapshot, and shows only a numeric
  reference when the original is outside the loaded rows. Ordinary
  editing and read-marker behavior remains separate.

Synthetic tests cover exact scoped source selection, marker/DM organization,
body/wire limits, one-shot delivery, missing parent, ambiguous acknowledgement,
scope revocation and cancellation. The composer locks ambiguous delivery until the user refreshes the original conversation.

## Loaded reply navigation

Open **Search this conversation → Replies in loaded messages** to inspect
connected branches of replies already in the current chat timeline. Only
valid earlier-parent edges between currently loaded, unique message IDs
are shown. Counts are for the loaded snapshot, not the complete conversation.
The view lists up to 50 recently active loaded branches. Each selected branch
shows up to 50 chronological loaded messages per page, with Previous and Next
for additional messages already in the current loaded snapshot. No history is
fetched to fill these pages. It displays author labels,
timestamps, direct-reply counts and message IDs, not copied message bodies.
Missing/deleted/unloaded parents are not fetched and an earlier parent may
exist outside the first loaded message. Choose a message to close search and
focus its current timeline row after independently revalidating the branch,
edge and conversation. No additional history fetch, network request, follow/mute,
notification or read-marker mutation is performed by this navigator.
