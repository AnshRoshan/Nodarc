# Optional hybrid TLS diagnostic

Hybrid TLS 1.3 key agreement is not equivalent to a quantum-safe application.
The standardized X25519MLKEM768 group combines classical X25519 and ML-KEM
([RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html)). The certificate
authentication in this fixture remains conventional ECDSA, and the backend
HTTP hop, storage, application encryption, identity and recovery are outside
the TLS check.

From the reviewed checkout on a Linux/amd64 host with a **local Docker
daemon**, OpenSSL, and a Go 1.25+ compiler (standard TLS connection state
exposes the negotiated group starting in Go 1.25), first build or load the
reviewed image. Pass its **local image ID**, not a registry digest or tag:

    sh scripts/isolated-pq-tls-smoke.sh sha256:<reviewed-local-image-id>

The script does not pull, publish, or use real accounts. It uses the image's
embedded entrypoint and Caddy binary, with a fixture-only TLS certificate
override and no curve or protocol overrides. Its network-none container
has no published ports, never uses ACME, and trusts only the generated local
certificate authority. The disposable leaf key and probe are mounted
read-only; the CA key remains outside the container. No trust is added to the
host. The fixture observes TLS connection state and app readiness, rather
than inferring a negotiated group from a server version or a cipher suite.

It checks TLS 1.3 with a hybrid-only offer and with a hybrid/classical offer,
both of which must negotiate X25519MLKEM768. It separately exercises a
classical-only TLS 1.3 client and expects X25519 for compatibility. An optional
TLS 1.2-only probe reports an observed legacy connection, or reports that none
was observed without inferring a rejection policy. No fallback is counted as
hybrid success. This is a compatibility diagnostic, not a hybrid-only server
policy or an active network downgrade test. The ordinary loopback HTTP mode
is unchanged.

Use results for that exact image only; the distro's Caddy version/build can
change between builds. Do not advertise hybrid HTTPS support from static tests
alone or imply a publicly deployed endpoint is verified by this fixture.
For server configuration, see [Caddy TLS documentation](https://caddyserver.com/docs/caddyfile/directives/tls).
