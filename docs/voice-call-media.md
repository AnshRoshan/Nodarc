# Direct voice media controller (private integration candidate)

This controller owns one already accepted voice-only call's local
peer/media lifetime. The selected-DM signaling owner injects browser
operations only after the local consent and current accepted-poll
checks. All peer, capture, audio playback and clock operations are
injected; the focused tests use only fake peers and media tracks.

The owner must verify the locally consented, current accepted DM mailbox
before creating the immutable grant, then explicitly open this exact
lifetime. No peer, microphone request, playback or SDP is allowed before
admission. The scope predicate and abort signal belong to the authenticated
signaling owner; authorizations are short-lived, are not inferred from peer
connection state, and must stop the lifetime on logout, membership/account
change, expiry, lost fresh lease, hidden page or page departure. A restored
page must not resurrect a closed lifetime.

Only the caller creates one send/receive audio transceiver. The callee
applies its validated remote offer first and associates the one resulting
audio transceiver before answering. Both initially have no sending track.
An explicit Enable microphone gesture calls the injected
`getUserMedia({audio:true,video:false})`; the result must be exactly one
live audio track. It stays disabled during replacement and is enabled only
after current authority is rechecked. Mute toggles the existing track's
enabled state; it does not promise the physical mic has been released.
Playback is a separate explicit user action, including after autoplay
permission failure. A playback adapter must attach/release only the
supplied track of this call; an old pending play completion must not stop a
newer call's audio. Device interruption, failed/closed/disconnected peer,
scope loss and explicit End release local and remote tracks, playback,
timers, listeners and peer. Late permission or playback results cannot
restart a disposed call.

Send only the exact validated caller offer or callee answer produced by
the controller, acknowledge the local description only on a positive
server acknowledgment, and send each drained candidate once thereafter.
Use the scoped server event order/cursor externally. Apply each received
description/candidate sequentially to this exact accepted lifetime; close
on any refusal or uncertain action. The controller admits one audio SDP
section using the DTLS-SRTP profile, SHA-256 fingerprint, RTCP multiplexing
and host UDP component-one ICE candidates only. It does not interpret SDP
beyond those bounded structural checks or replace browser validation.
There is no SDP rewriting, renegotiation, silent relay fallback, external
ICE service or automatic retry. Peer creation is configured with empty
`iceServers`; this reachable-host first slice can fail across NAT/firewalls.

Accepted invitation state is not media connectivity. Connected is observed
from the peer only after both descriptions and local signaling
acknowledgment. Selected candidate-pair stats are used to report confirmed
host UDP when available, otherwise transport is unknown; a positively
observed unsupported route closes the call. The controller does not
collect/log network addresses or full statistics. This does not establish
independently verified peer identity, post-quantum operation, or an
operator-resistant E2EE claim.

No video, camera permission change, recording, background call recovery or
native call support is included. The selected-DM integration is exercised by
synthetic fixtures; real device permissions and browser media transport
are not yet established and require separately reviewed device/network tests.
