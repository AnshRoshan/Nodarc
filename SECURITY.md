# Security Policy

## Reporting a vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

In this repository’s **Security** tab, select **Report a vulnerability** if
GitHub offers that option. If it is unavailable, use a private security
contact explicitly offered by the repository maintainer. If no private
channel is listed, ask the maintainer for one without disclosing the issue.
Do not post vulnerability details, personal data, keys or tokens in a public
issue, pull request or discussion.

In a private report, include the affected version, source commit or verified
image digest, the impact, and relevant reproduction details with secrets and
live data removed. Coordinate any public disclosure with the maintainers.

## Supported versions

Security fixes land on `main`. Use a current build from a reviewed commit or
an image independently verified to match it.

## Scope notes

- Passwords are stored as bcrypt hashes.
- An empty database requires an explicit first-run owner password. Existing
  installations are not reset on upgrade: rotate a legacy default in Settings
  → Security before exposing the service.
- Nodarc is designed to sit behind HTTPS (set `COOKIE_SECURE=1`). Reports that
  rely on running it over plain HTTP on an untrusted network are out of scope.

## Message confidentiality

Nodarc trusts the server with message contents. See the [confidential
conversation design](docs/confidential-conversations.md) for the current
boundaries and the review required before offering end-to-end encryption.
