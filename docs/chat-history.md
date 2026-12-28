# Conversation history API

Nodarc retains group and direct messages until their ordinary deletion,
conversation clearing, account or organization cleanup. The live chat APIs
continue returning their recent 300 messages and typing state. The history
routes make earlier messages available without modifying that live flow.

Use an authenticated, same-origin GET:

- `/api/chat-history/groups/123?limit=50&before_id=800`
- `/api/chat-history/dms/456?limit=50&before_id=1200`

The direct-message route targets one peer of the signed-in account. The owner
must also specify the organization, for example `&org=12`; non-owner requests
are bound to their own organization. There is no API for selecting a third
party's DM pair. Group access is checked against current scope and membership.

Omit `before_id` to fetch the latest page, or supply a positive message ID to
fetch older messages strictly before it. The optional limit defaults to 50
and accepts 1–100. The reply contains:

- `messages`: chronological, oldest first, with message text, attribution,
  timestamps and reaction totals; group polls contain vote totals and the
  requesting viewer's choice, never voter IDs.
- `has_more`: whether another older message existed at this read.
- `next_before_id`: the oldest returned ID when more history exists; otherwise
  null.

For an existing live thread, fetch the first older page using the oldest live
message's ID, then continue with `next_before_id` until it is null. The cursor
is an exclusive bound, so deleting a cursor message or receiving newer
messages does not shift the page. It is not a reference that grants access.
A newly deleted older record can naturally disappear between reads.

Each page and its aggregate metadata are read from one SQLite snapshot.
History does not mark a conversation read, emit notifications, publish typing
state, write messages, or stream attachment data. It uses the existing chat
encryption response envelope and no-store headers. Former group members'
retained message text keeps neutral attribution if they now belong to a
different organization. The API does not expose their new profile.

In a full 300-message group or DM window, select **Load older messages**
at the top of the conversation. Earlier pages appear above the current view;
they do not advance your read position. Transport failures offer a retry.
Changing conversation or losing access clears the loaded pages.

## Standalone browser pagination controller

`createChatHistoryPagination` in `src/chatHistoryClient.ts` provides a private
in-memory, encrypted, read-only client for this API, bound to the rendered chat session.

- Create one controller per keyed authenticated chat session using the current
  viewer, resolved organization, exact group or DM peer, and the session's
  incarnation guard and abort signal. The scope includes the organization even
  for non-owner users; the DM URL sends that organization explicitly. Dispose
  synchronously when changing conversation, organization, account, or access.
  A returned old page cannot populate a new visit, even when the IDs match.
- Feed `replaceLive()` only the existing successful, accepted live-read-fence
  snapshot. Its `live` and `latestLiveId` stay separate from the combined
  `messages` rendering projection. Typing, unread/read markers, latest-message
  notifications and new-message auto-scroll must keep using the existing live
  path. For an explicit older-page click, preserve the first visible message's
  scroll anchor before calling `loadOlder()`; `change: "prepend"` signals an
  admitted older page, not arrival of a new message.
- The recent API returns at most 300 rows. A shorter successful live window has
  no missing older rows; a full window permits an older-page read from its
  oldest ID. Only one explicit 50-row page request may be in flight. Validate
  chronological IDs, page size, strict exclusive cursor progress and the
  returned metadata before merging. The subsequent request keeps the numeric
  cursor even when the boundary row is deleted. Newer live traffic does not
  shift a history cursor or cause older-page requests automatically.
- Recent server snapshots win overlap, including edits and deletions in their
  covered ID range. While history is open, previously seen rows that age out
  of an overlapping recent window remain historical snapshots so new messages
  do not silently drop known rows. A disjoint window resets/re-anchors rather
  than pretending that messages in an unseen gap were loaded. Display
  `windowReset` honestly. Historical snapshots (including aged-out rows) are
  not a live subscription: remote edits/deletions outside the current recent
  window may only be seen after reloading history. Loaded older snapshots
  accumulate in this session's memory; only each page is bounded. A future UI
  can add an explicit retention budget/eviction policy for long visits, with
  truthful re-anchoring when records are evicted. A successful local
  historical edit/reaction/poll mutation should call `resetOlder()`; a
  confirmed deletion calls `removeConfirmedMessage(id)`, and a confirmed clear
  calls `clearConfirmed()` alongside existing live-read-fence invalidation.
  These operations abort stale pages. Do not enable historical mutation
  controls without wiring their reconciliation.
- A transient failure keeps the same bound for an explicit retry, but a
  401/403/404 clears both controller projections and prevents reuse; the UI's
  existing access handling must remove the departed chat. Never log message
  contents, persist old pages, or treat a history response as additional read
  receipts or notifications.

The synthetic controller tests exercise group/DM paths, cursor deletion,
new arrivals during requests, authoritative overlap, reset and scope races,
malformed metadata, and denied access. They complement the backend and rendered conversation checks.
