# Confidential conversations: design for review

**Status: proposed, not implemented.** [Issue #123](https://github.com/AnshRoshan/Nodarc/issues/123)
tracks this review. There is no confidential-conversation setting today.

## Who can read a message?

Today the self-hosted server is a trusted endpoint. It opens the
[chat and live-edit envelopes](../rustpad-server/src/crypto.rs), and
[history reads message text from SQLite](../rustpad-server/src/database/chat_history.rs).
Optional file-object sealing does not encrypt the whole database. Application
ZIP exports can contain plaintext. Use HTTPS, restrict access to the host and
protect backups separately. Neither installation on a phone nor the
[hybrid TLS diagnostic](pq-tls-diagnostic.md) changes these boundaries.

The proposed first scope is **new, explicitly marked text conversations only**.
The goal is that only approved participant devices can read messages, even if
someone obtains a copy of the server database, backups, or delivery traffic.
Keep existing conversations separate. Never relabel historical messages or
silently resend to an ordinary conversation if a recipient is incompatible.

| Trust boundary | What the proposed mode must make clear |
| --- | --- |
| Delivery service | It can still observe account and device routing, membership, timing and sizes; it can delay or drop messages. Do not promise anonymity or availability. |
| Client and identity | A server that supplies the web client can also change its code. Installing the website does not establish an independent trust anchor. Before promising protection from an active host, identify a trusted client distribution/update path and a way to verify participant devices independently of that host. |
| Participant devices | A compromised device or a recipient can retain or share plaintext. Removing a device cannot recall messages, screenshots or previously downloaded files. |

## Identity, membership and recovery decisions

- Treat each device as a distinct participant. Signing in, resetting a
  password, accepting a group invitation or becoming an administrator must
  not by itself enroll a decryption key. Show which device is being added,
  require verification and notify existing devices of changes.
- Make revocation a key-state change as well as a server permission change.
  Exclude removed devices from **future** messages after the membership
  change takes effect. A new device gets no past history by default.
  If an offline client cannot establish current membership, do not send.
- First-scope recovery has no server escrow: an already verified device may
  authorize a replacement; losing every device means losing access to the
  old history. Explain that outcome **before** enrollment. Restoring a server
  snapshot must not silently re-enroll an old device or roll back membership.
- Keep message bodies and keys out of server logs, notification previews,
  moderation/search indexes and plaintext export paths. Do not offer server
  search, shared editing, attachments, polls or history export in this mode
  until separately designed. The [direct-file feature](direct-dm-transport.md)
  is separate; do not automatically fall back to it or to a server upload.

## What to verify before implementation or claims

1. **Protocol review.** Evaluate maintained implementations of a complete
   messaging protocol, not individual primitives. [MLS (RFC 9420)](https://www.rfc-editor.org/rfc/rfc9420.html)
   and its [application architecture (RFC 9750)](https://www.rfc-editor.org/rfc/rfc9750.html)
   are candidates for review, not an implementation decision. Document who
   binds devices to people, how clients authenticate membership changes, and
   who controls client updates. Obtain independent protocol/integration review
   before changing production formats.
2. **Compatibility rehearsal.** On disposable accounts, test phone and desktop
   enrollment, new/removed devices, offline rejoin, recovery, database restore,
   older clients and unsupported versions. Verify two implementations agree
   using the selected protocol's published vectors and interoperability tests.
   Confirm neither the server nor its exports/logs contain the synthetic
   message or device secrets. Fail closed on unsupported versions; keep
   existing trusted-server conversations usable and distinctly labeled.
3. **Post-quantum migration is separate.** Inventory key establishment,
   identity signatures, device updates, recovery and stored history by layer.
   [FIPS 203](https://csrc.nist.gov/pubs/fips/203/final) specifies ML-KEM for
   key establishment; [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final)
   specifies ML-DSA for signatures. Neither is a messaging protocol or an
   application certification. Require a reviewed protocol profile, maintained
   libraries, authenticated version/suite selection, upgrade and retirement
   rules, and measurements on supported phones before enabling any such mode.
   Do not construct a custom hybrid or substitute a KEM in the existing
   envelope. [RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html)
   concerns TLS key agreement only; verify the negotiated group for the
   specific endpoint before making even that narrower transport claim.

Until these decisions, tests and independent review are complete, describe
Nodarc as a **trusted-server** collaboration app, not E2EE or quantum-safe.
