# Consent-bound direct DM file data channel

The browser transport is for one explicitly accepted, 1:1 direct file transfer.
It is **not** a general file repository, offline sync service, relay, or room
broadcast. The authenticated signaling controller owns peer authorization,
invitation/acceptance, session binding, status polling and expiry; the
data-channel module does not authorize peers or maintain a mailbox itself.

- The sender explicitly chooses a file and computes its local SHA-256 manifest
  with `describeDirectFile(file)`. The offer is a trimmed safe basename (at most
  255 UTF-8 bytes), 1 to 16 MiB of bytes, and lowercase SHA-256 hex. Zero-length,
  oversized or unsafe names are rejected. Both peers must actively consent to
  direct connection and its potential peer network/address exposure. Do not
  start WebRTC or exchange SDP/ICE until the server reports that exact invitation
  accepted by both current DM endpoints.
- Pass an immutable snapshot `{id, role, state: "accepted", name, size, sha256,
  expires_at}` from that authenticated current mailbox. `id` is 64 lowercase hex
  characters; `expires_at` is Unix seconds. Each `DirectFileScope` has a local
  abort signal and `isCurrent()` checking the same mailbox/session/DM scope. The
  controller must continuously check the accepted authorization via the signaling
  lease/poll mechanism (fresh authorized cookie on every poll); on any switch, logout, rejection, stale grant, lease loss
  or cancellation observed by polling, abort and close the peer. The transport cannot instantaneously revoke an already established channel or retract bytes
  already shared and cannot establish identity or revoke an offline process.
- `openDirectFilePeer(grant, scope)` creates a fresh peer with `iceServers: []`;
  call its returned `close()` on every exit. The sender alone calls
  `createDirectFileChannel(peer, senderGrant, scope)` to create one ordered,
  reliable, in-band data channel (`cortex-direct-file-v1`, protocol
  `cortex-dm-file-v1`). Immediately attach `sendDirectFile` before negotiation;
  the receiver attaches `receiveDirectFile` to the accepted peer's datachannel
  event, rejects any extra/unexpected channel, and does not initiate an offer.
  Keep signaling data limited to host ICE and the data channel; do not configure
  external STUN/TURN or automatically fall back to server upload. A direct path
  can fail (NAT, browser policy, network or firewall). A user can separately
  choose ordinary server-mediated sharing after failure, not automatically.
- The receiver explicitly accepted the manifest before allocating memory. It
  sends a bounded versioned ready frame for that transfer ID. Sender reads and
  rechecks the selected file's original hash only after that readiness and
  current authorization. Ordered binary frames contain a 4-byte big-endian
  offset plus up to 16 KiB of bytes. A high/low buffer watermark bounds queued
  data. The receiver refuses duplicates, gaps, oversized/short chunks, extra or
  mismatched control frames, early end, and any length/hash mismatch. Only after
  verifying the complete accepted SHA-256 may it acknowledge. Sender success is
  the recipient's verified acknowledgement, **not** proof of disk save. An
  unacknowledged outcome is uncertain; no automatic retry or fallback.
- Receiver returns a single verified `application/octet-stream` Blob and accepted
  filename. The UI must make download a separate explicit user action; do not
  auto-save, render executable content, persist bytes, or log file/SDP details.
  Cancellation, expiry, unsupported browser, malformed input and disconnection
  discard partial data. Each transfer is bounded by both server expiry and a
  local two-minute cap. Secure browser Web Crypto is required. WebRTC protects
  data in transport with DTLS; authenticated signaling still mediates invitations
  and endpoint selection. No claim of anonymity or independently verified peer
  key identity is made by this module.

The focused tests exercise synthetic file bytes over paired fake data channels,
including bounded transfer, consent, wrong IDs, SHA-256, malformed frames,
backpressure, revocation, expiry and acknowledgement loss. Actual inter-device
ICE/NAT/browser interoperability requires a supported real browser environment;
no external ICE server or live workspace was used in these checks.

## Authenticated browser signaling controller

`createDirectDmController` in `src/directDmClient.ts` binds this transport to
the existing encrypted, session-cookie authenticated signaling API. It sends no requests until `start()`. In an authenticated visible direct
message between distinct current organization accounts, open Direct file
transfer to start reviewing that conversation's transfer status. The user may
then select one file and explicitly consent to send an invitation, or review
and separately consent to accept an incoming offer. Instance-owner accounts
and group chats do not have this control.

- Instantiate only for the current visible 1:1 DM with an immutable viewer,
  peer and organization scope, an abort signal, and a live `isCurrent` guard.
  The caller must dispose synchronously on any account/DM/organization/pane
  change or logout. The controller also checks document visibility, a local
  watchdog and every asynchronous operation. It never stores a file or grant
  across a reload, nor can an accepted transfer found by GET in another tab
  reopen a peer, even if both tabs share a session cookie.
- Show the direct-network/address disclosure before obtaining a user's
  affirmative consent. Sender calls `invite(file, DIRECT_IP_CONSENT)`. Recipient
  sees only the current scoped offered manifest and explicitly calls
  `accept(id, DIRECT_IP_CONSENT)`. Use `cancel(id, "decline")` for an
  explicitly reviewed incoming offer or `cancel(id, "leave")` for an active
  attempt; a stale action must not affect a replacement or verified receipt.
  Automatic scope loss just closes locally and the server's short lease expires.
  No signaling starts without the exact local invitation/accept acknowledgement
  and fresh accepted mailbox poll. A caller must never invoke these actions
  merely because new status appeared.
- GET is discovery only. The visible, authorized DM's existing direct-file
  button may show a generic incoming-invitation marker from encrypted status
  checks at six-second intervals (one request at a time, three-second timeout).
  Outside the opened dialog it retains no manifest or invitation ID, does not
  renew leases, and never automatically opens, accepts, signals or connects.
  Checks stop on opening the dialog, scope/access loss, hidden document or
  page departure; a missing, expired, invalid or denied status clears the
  marker. Off-screen conversations receive no direct-offer checks.
  While a locally consented transfer is active, one
  serialized POST poll per second renews authorization and reads the bounded
  mailbox. A five-second monotonic client freshness fence, the server expiry
  and two-minute local transfer deadline stop the peer even if a request or
  browser API stalls. Only successful application of an event advances the
  cursor. The sender sends one offer; the receiver sends one answer; local host
  ICE is queued until the corresponding description is acknowledged. A remote
  data channel received while the answer ACK is pending cannot start receiving
  bytes until that ACK arrives. Unexpected/malformed/replayed signals, channels,
  or authority loss stop the attempt. No STUN/TURN, retry, relay or upload
  fallback is configured.
- The `sent` state describes the recipient's integrity ACK, not disk save.
  `received` means a verified in-memory inert Blob is ready. The panel calls
  `takeReceipt()` on a separate explicit Save click, with the same active
  scope; scope loss/dispose discards it. No automatic download, persistent body,
  content preview, remote URL, or logging. Successful transfers stop polling,
  so the server signaling state expires naturally without racing the final
  data-channel ACK. A finalized, already shared copy cannot be retracted.

Synthetic API/peer lifecycle tests cover consent, cross-tab status, stale
scope and delayed results, ordered signaling/acknowledgements, local lease
expiry and the explicit receipt. A synthetic mounted dialog exercises explicit consent, cancellation, verified
receipt save and object-URL release. These checks do not prove real
inter-device ICE connectivity. Actual connectivity is still unverified; a
direct attempt can fail and never falls back to a relay or ordinary upload.

## Optional two-browser diagnostic (same isolated machine)

After reviewing stable `main`, manually run **Actions → isolated-direct-peer-smoke**
on the `main` branch. This is a separate diagnostic, not an automatic PR/push
build, production deployment or live file transfer. It installs pinned
Playwright/Chromium and esbuild on the disposable standard hosted runner, then
starts a new network namespace with loopback and an entirely internal virtual
interface pair using documentation-only addresses. No default route, host
interface, external STUN/TURN, microphone, or real account is used. An
unsupported namespace or missing host ICE must fail visibly; the test never
falls back to the host network or disables browser privacy features.

The fixture runs the actual direct-file transport and signaling controller in
two independent Chromium processes, with an in-memory synthetic, scoped
mailbox injected in place of the HTTP API. It checks affirmative consent and
decline before peer creation, stale scope refusal, real SDP/host ICE exchange,
both selected candidate types, exact deterministic fixture bytes and
integrity acknowledgement, resource closure and an explicit one-shot inert
receipt. It does not save the file to disk or log SDP, IP addresses or
signaling payloads. It is distinct from the native Rust authorization tests;
it does not exercise the real HTTP server/session end-to-end or the final DM
panel. Even a successful run would establish same-machine browser transport
only, not real LAN/WAN/NAT connectivity, general network compatibility,
huddles or independently proven peer identity.

For a supported disposable Linux system, install the same pinned diagnostic
tools in a separate local directory and set `CORTEX_PEER_DEPS` to its absolute
path, and `PLAYWRIGHT_BROWSERS_PATH` to the local Chromium cache. Then run
`sh scripts/run-direct-peer-browser-smoke.sh` from the reviewed checkout. The
wrapper requires noninteractive local namespace privileges; it runs browsers
as the invoking unprivileged account, and refuses to run on the ordinary
network. If the environment cannot prepare that namespace, the diagnostic is
unverified rather than successful.
