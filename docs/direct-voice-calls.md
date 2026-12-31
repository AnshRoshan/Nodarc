# Direct voice-call signaling (first slice)

This first-slice candidate combines a bounded signaling contract with an
explicit voice-only call control in a currently selected direct-message
conversation. It does not provide video calls, background ringing, call history, recording,
conference calls, relays or Internet/NAT traversal guarantees. The ordinary
message and direct-file transfer routes are unchanged.

Both peers must be current members of the same assigned organization with
ordinary user/admin accounts. The instance owner cannot participate using its
cross-organization privilege. Each request resolves the live session and
verifies the caller's expected current account, then the exact peer and group
of accounts. The caller and accepting callee are bound to their actual browser
sessions; only a session-token digest is held in the call registry. Multiple
sessions may discover a ringing invitation for the same callee, but only the
one that accepts may negotiate or poll an accepted call.

`GET /api/dm-call?with=PEER&org=ORG` checks current scope and returns either
`{"call":null}` or one call descriptor with `id`, `role` (`caller`/`callee`),
`state` (`ringing`/`accepted`), `mode` (`voice`), `expires_at`, `events` and
`next_cursor`. Use `X-Cortex-Call-Viewer` as the expected actor ID, never
as authorization. Status responses contain no mailbox events. The server's
`accepted` state confirms mutual signaling consent, not that media connected.

`POST` to the same URL requires `X-Cortex-Call-Action: 1`; use the existing
same-origin encrypted envelope when available. The voice endpoint checks the
actual 64 KiB body limit before parsing, admits only the exact borrowed
base64 `iv`/`ct` schema and valid-length P-256/nonce/ciphertext fields, and
checks the decrypted byte limit and typed action fields. AES-GCM failure never
falls back to plaintext. Action bodies:

- `invite` + `consent: "direct-voice-ip-v1"`: start one ringing invitation.
- `accept` + exact `id` + same consent: accept as current callee and bind session.
- `decline` + exact `id`: callee ends an unanswered invitation.
- `cancel` + exact `id`: caller ends its unanswered invitation.
- `hangup` + exact `id`: either bound participant ends an accepted call.
- `poll` + exact `id` + `cursor`: accepted-session signaling mailbox/heartbeat.
- `signal` + exact `id`, `kind` (`offer`, `answer`, `candidate`) and bounded
  `payload`: caller sends one offer, callee one answer, and each participant
  sends its own ICE candidates only after its SDP. No renegotiation.

SDP is limited to one audio media section using UDP/TLS/RTP/SAVPF, RTCP mux,
and a SHA-256 fingerprint, with default or explicit sendrecv direction. Only
host UDP component-one ICE candidates are admitted;
no external ICE servers or relay candidates. The server validates this narrow
envelope, not the semantics of the browser's SDP/ICE connection. Event sequence
numbers and acknowledged cursors bound each mailbox to 64 events and 64 KiB;
SDP is bounded to 16 KiB and candidate JSON to 2 KiB. The instance admits at
most 64 pending or accepted calls and one per participant, with no invitation
queue. Invitations expire at 60 seconds; accepted calls expire after an hour
or after 20 seconds without either participant's accepted-session polls.
Expired records are also periodically discarded without callers polling.
Access and bound session validity are checked on each request.

The selected-DM controller obtains independent direct-address consent from
both participants and invoke microphone permission only on an explicit local
user gesture after acceptance. Use a fresh peer connection with no STUN/TURN
configuration, direct host UDP candidates, no camera, and no server media
transport. Never infer connection success from acceptance or an uncertain
mutation receipt. Stop every local track and peer connection on end, denied
access, expiry, navigation, scope/session change or a hidden page; in-app media
is foreground-only in the first slice. The app cannot guarantee termination
of uncooperative peers' already-established direct traffic. Video requires a
separate narrowly reviewed camera permissions change; current headers forbid
camera access.

Direct peers may learn each other's network addresses. Signaling metadata
(and therefore possible network addresses) is visible to the trusted server
while transiently routing SDP/ICE. It is not stored in database tables, app
exports, call logs or recordings. Media does not pass through this server;
real WebRTC peer reachability and encrypted media behavior require actual
browser interoperability and permission testing before release. Host-only
ICE can work on a reachable local network but often fails across restrictive
NATs or firewalls. Later self-hosted relaying is a separate design and is not
enabled automatically.

The voice control requires a supported secure browser context (HTTPS or the browser’s trusted localhost context) and uses a single header action. An incoming invitation in the
currently selected visible DM is announced without opening a call or acquiring
media. Review the disclosure and explicitly start a call or Accept muted.
Microphone enablement and remote audio playback are separate gestures;
muting keeps the selected microphone track disabled, not released. A call
panel cannot be opened on top of an active voice-note recording, attachment
staging, or direct-file panel. Existing audio previews are paused on opening
and never automatically resumed. End releases local resources immediately
before the best-effort exact hangup request; closing or leaving the selected
DM never resumes the call from server status.

The integrated source uses an accepted poll as a fresh authority fence,
strict cursor/event admission, and a local monotonic five-second lease guard.
An uncertain response is not retried. The mounted browser fixtures substitute
all call signaling, peer, capture and playback objects with synthetic
fixtures. Passing those tests does not establish real device permissions,
actual host-only connectivity, WAN reachability, or production readiness;
an isolated two-browser and actual permission validation remain release gates.
