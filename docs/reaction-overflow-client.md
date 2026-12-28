# Bounded reaction controls

The `ReactionOverflow` component renders full legacy reactions or the
opt-in bounded response after the backend paging contract is available. Live
chat and history use `X-Cortex-Reaction-Pages: 1`; the control only requests
`POST /api/reaction/page` when actual response metadata indicates a paged
message. No tail request is made merely by rendering, scrolling, or receiving
an unchanged live snapshot.

The existing keyed, authorized chat session provides:

- Preserve `reaction_overflow` and `reaction_next_offset` on both live and
  validated history message objects, including their current message IDs.
  The message equality/fingerprint must include both fields so an increase or
  decrease in hidden values reaches the component. Send the opt-in marker
  on both live and history fetches only after the server route is available.
- Pass the exact resolved viewer/org/group or DM peer, message ID, the chat
  lifetime AbortSignal, and its active scope guard. A pane hiding or departing
  its conversation invalidates that lifetime; do not reuse it on re-entry.
  Pass the existing deliberate reaction toggle handler, and the chat's
  access-loss callback for current 401/403/404 errors.
- Complete legacy lists remain unabridged and do not call a paging endpoint.
  Bounded values use the explicit load-more control; a changed live prefix or
  overflow, overlap, empty continuation, or detectable ordinal shift discards
  the inconsistent tail rather than presenting it as a complete set. Refresh
  requests the first page, and is available for previously expanded tallies.
  Both the picker and existing reaction chips share one in-flight mutation
  fence per message; paged controls refresh the authoritative prefix after
  completion. The existing history invalidation behavior remains in effect.
  Hiding the document or leaving the pane discards loaded extras and pending
  continuations; no tail data is fetched while hidden.

Offset paging cannot detect a hidden value swap or tally change when the
first page and count are identical. Expanded values are an ephemeral
snapshot; the deliberate Refresh control discards the tail and re-reads the
prefix, after which the user can load fresh later pages. No expanded values
are persisted, and a new visible prefix or count invalidates the expanded tail.
