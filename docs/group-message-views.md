# Optional group message view reports

These reports are **off by default**. Each organization account may choose to
share reports when it displays individual messages in an organization or group
conversation. They are not generated from historical unread markers or from
merely joining a conversation. Personal conversations and direct messages do
not participate in this first version; neither does the instance owner's
privileged cross-organization activity.

A message author who still has access to that group can request the number of
distinct other currently eligible organization accounts that reported a view
and still share reports. The count is not a delivery receipt or proof anyone
read or understood the text. Zero means no reports, **not** that nobody saw the
message. It is a report about the message identity, not a guarantee that an
edited version was read. Only the aggregate is returned through the API;
individual reader identities, precise activity timestamps, and device or
network metadata are not returned. Client conditions and client reports are
not independently verifiable proof of human attention.

The server needs to retain a message/account association to deduplicate the
count. Operators who can inspect the database can inspect those associations;
this is not an anonymity guarantee against the server or its operators, nor
against inference in a small group. There is no activity timestamp on these
records. Reports remain only while both the message and consent are retained.
Turning sharing off removes one's reports rather than simply hiding them.
Account scope changes reset the preference; membership departures and room or
message scope changes discard affected reports. Rejoining or turning sharing
back on does not recreate past reports. Accordingly counts can decrease.

Portable organization exports and whole-instance ZIP exports deliberately omit
both preferences and reports. Restoring an archive resets sharing to off and
does not transplant activity records. A raw database or disk backup may still
contain these associations and must be protected like other private instance
content. Deletion is logical, not a guarantee of secure erasure from older
backups or storage pages.
