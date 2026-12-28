# AGENTS.md

Guidance for agents working in this repository.

## Commit hygiene — keep the history clean

- Follow the contributor identity and commit guidance in `CONTRIBUTING.md`.
  Use your own configured author identity, never a maintainer's identity or
  a signature that did not actually verify.
- Keep commit messages focused on the change. Avoid boilerplate AI-generated
  footers or tool branding, but preserve truthful attribution and any
  required disclosure.
- **Keep everything clean.** This is a public repo — never commit real domains,
  public IPs, emails, passwords, or API keys. Never commit `.env`,
  `seed_users.json`, `*.db`, or `graphify-out/` (all gitignored).
- Do not commit scratch files or local-only notes; keep those in `archive/`
  (gitignored).

See `CLAUDE.md` for project conventions and `DEPLOY.md` for operations.
