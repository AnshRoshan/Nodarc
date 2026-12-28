# Chat reaction budget

Group and direct messages accept up to 32 distinct reaction values. A person may
still toggle any already-present reaction, including on older messages with
more than 32 different values. Removing the last vote for a value releases that
slot; new values are refused with HTTP 409 until the count is below the limit.
No historical reactions are deleted or rewritten during upgrade or restore.
Plaintext mutation requests must declare `application/json`; the existing
encrypted client sends that type and its explicit `X-Cortex-EPK` header.

Live group and DM reads aggregate reaction counts in SQLite only for the
returned message page, in deterministic order. They retain the existing
`reactions: [{emoji,count,mine}]` shape and every legacy distinct value, with
additive `reaction_limit` on the response and `reaction_overflow` on each
message (the number of distinct values above today's limit, not hidden rows).
New messages cannot accumulate more than 32 distinct values through the
normal reaction API. A historical/imported oversized set is not bounded by
that limit; retaining it keeps existing client toggles usable. The opt-in
bounded contract below lets newer clients page the complete authorized
reaction set. Older clients do not silently lose access to legacy values.

## Bounded read contract (opt-in)

Clients ready to show overflow can send `X-Cortex-Reaction-Pages: 1` on
the live group/DM and paged history reads. Each message then contains at
most 32 distinct tallies, in SQLite BINARY emoji order; its
`reaction_overflow` is the number not shown and `reaction_next_offset`
is the next distinct-value index (null/absent when there is no next page).
The response includes `reaction_limit: 32`. For a remaining page call
`POST /api/reaction/page` with `{ "kind": "ws" | "dm", "msg_id": 123,
"offset": 32 }` using the existing encrypted chat envelope. The returned
page has the same reaction fields. Each call requires current access to the
message (group membership or actual DM participation), and the response
is not cacheable. Negative or arithmetic-overflowing offsets are invalid.
The endpoint is read-only and preserves all historic reaction rows.

The index is stable for an unchanged distinct set, not a durable snapshot
across requests. A change to the set can shift later indexes; refresh from
offset zero after a toggle or a live reaction update. Tally-only changes
do not shift the order. Each request uses a fresh authorized read snapshot;
there is no durable server-side cursor. The SQL restricts the aggregation to
the selected conversation and message IDs and returns only the selected
32-value slice. It still counts distinct historical values to report the
overflow, so this limits serialized tallies, not total SQLite scan work
or the individual length of an anomalous historical reaction value.

Requests without the opt-in marker preserve the existing full-read contract.
Current UI consumers can continue toggling and seeing every historic
value until they explicitly implement the overflow control.
