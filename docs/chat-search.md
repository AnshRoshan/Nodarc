# Scoped conversation message search API

Search is read-only and scoped to one currently authorized group or one
direct conversation of the signed-in account. It is separate from live chat
and durable history. It does not mark messages read, publish typing state,
store search terms, query other users' DMs, or transmit attachment bytes.

Send an authenticated same-origin POST with `x-cortex-chat-search: 1` and a
JSON payload (or the existing chat encryption envelope with
`x-cortex-epk`). POST keeps the term out of URLs and is not a mutation.
Responses use the same chat encryption envelope when requested and
`Cache-Control: no-store`.

- `/api/chat-search/groups/123`
- `/api/chat-search/dms/456`

Example payload: `{"query":"release plan","limit":20}`. A root account must
specify the direct conversation's organization in the body, e.g.
`{"query":"release plan","org":12}`; it can only search its own pair. For
a group the organization is derived from current group access. A non-root
DM request cannot specify a different organization.

Input is a non-empty literal term, 1–128 Unicode scalar values after
trimming, with no control characters. Matching lowercases Unicode scalars;
it is a substring match, not a regex, wildcard, locale-specific or full
Unicode case-folding, stemming or normalization. It searches the raw text
of human messages (including Markdown and poll questions), not filenames
outside message bodies, attachment contents, votes or reaction metadata.

Each request examines at most 300 scoped candidate messages before an
exclusive ID bound, newest first, and returns up to 20 matches by default
(1–50 allowed). This deliberately bounds work without a search index.
Current messages are limited to 8000 UTF-8 bytes; search reads at most
that prefix of any oversized legacy message. Each result has the message
ID, display author, timestamps and a short plain-text `excerpt` around
the first match, with `excerpt_before` and `excerpt_after` flags. These
flags mark omitted preceding/following text; render the excerpt as text,
not HTML or Markdown. No email is included; the author of a retained
group message who has moved organizations is labeled Former member.

A successful reply has:
- `results`: newest first.
- `searched_messages`: the number of candidate messages examined.
- `has_more`: older candidate messages remain, not a promise of older hits.
- `next_before_id`: exclusive cursor for the next request with the same
  term, or null if the search reached the beginning of the conversation.

If the first window has no matches but `has_more` is true, there is
still older history to search. Continue explicitly with the same term and
`before_id` set to `next_before_id`, even if the result list is empty.
The cursor tracks the last examined message, not just the last hit, and
works even if that message is deleted. New messages appear on a fresh
search, not older pages. Concurrent edits/deletions can naturally change
which historical matches exist. There is no global full-text index,
global results count or attachment search.

## Standalone browser search controller

`createChatSearchController` in `src/chatSearchClient.ts` connects the
existing encrypted fetch path to this API. In a group or DM, choose **Search
this conversation**, enter a term, and press **Search**. Typing alone never
runs a search. Use **Search older messages** to scan another candidate window.
Closing the dialog clears the term and results. Plain-text snippets are not
links to unverified messages.

Each fetched match shows its creation time in the browser's local timezone.
**Filter fetched matches** narrows only the already returned literal-search
snapshots by displayed author label and inclusive local calendar dates. Equal
display labels are grouped; they are not unique identities. Filtering does
not make another request or modify the candidate cursor; **Search older
messages** remains available when a filtered page has no matches. The count
distinguishes displayed matches, fetched matches and messages scanned, not a
conversation-wide result total. A new search resets the filters. Filtering a
match out of the list closes its open context. Attachment presence is not
inferred from partial excerpts.

- Create one instance for the keyed authenticated conversation incarnation,
  with viewer, resolved organization, exact group/DM target, live scope guard
  and abort signal. Dispose on account, organization, conversation or access
  changes. Search terms, cursor and snippets are never sent to the live chat
  path, persisted, or included in URLs. The same term submitted again starts
  a fresh search and cancels any older request.
- Call `submit(term)` only on explicit search, not automatically on keystrokes.
  The controller validates the literal term's Unicode scalar count and control
  characters without changing its case or normalization. The server performs
  matching. Call `continueOlder()` only on an explicit user action; it preserves
  the original term and last examined numeric cursor, including zero-hit
  windows and deleted cursor messages. It does not auto-scan additional pages.
- Results are newest-first plain-text snippet snapshots; render as text,
  never HTML/Markdown or executable previews. `searchedMessages` counts
  candidates across admitted pages, not total conversation messages or total
  hits. `hasMore` means more candidates may exist, not a promise of more hits.
  Loaded snippets accumulate in session memory only; each server page is
  bounded, not the whole session. A future UI can add an explicit retention
  policy for long searches.
- Keep search separate from live-message arrival, history pagination, read
  markers, typing, notifications and attachment bytes. A result ID never
  grants a new read capability; opening a historical match needs separately
  authorized navigation in the same conversation. No automatic result opening
  or marking read. Search snippets are not live subscriptions; clear or
  explicitly rerun after a confirmed message edit/delete/clear or to observe
  newer messages.
- A transient failure retains the prior candidate cursor for explicit retry.
  A 401/403/404 clears the term and results and makes the controller unusable
  until a newly authorized conversation is instantiated. No raw server error
  body or snippets are logged by this controller.

Synthetic client tests cover explicit Unicode term admission, same-term
continuations through empty windows, candidate-vs-hit cursor behavior,
new-query and scope cancellation, malformed responses, metadata projection
and denied access. The dialog keeps result excerpts separate from the live conversation.

Select **View context** on an individual match to explicitly read the current
message together with up to nine preceding same-conversation messages. The
existing authorized history endpoint uses the selected hit ID plus one as
its exclusive cursor. This is a bounded snapshot, not a timeline jump or
read receipt. The panel displays plain text only (long bodies are shortened)
and does not fetch links, Markdown attachments or other resources. If the
match was removed, no surrounding rows are shown. Context cancels on a new
search, closing the panel or conversation, or switching scopes; loss of
authorization removes the conversation just as for search and history.
