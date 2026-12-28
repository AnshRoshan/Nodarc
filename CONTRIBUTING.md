# Contributing to Nodarc

Thanks for your interest in improving Nodarc! This is a self-hostable team
workspace with real-time communication and collaborative editing built on
Rust + WebAssembly (OT core) and React + Monaco.

## Getting started

The dev Compose environment uses a host-built WASM package. Install a Rust
toolchain with a C compiler/linker, `wasm-pack`, and the
`wasm32-unknown-unknown` target (see [README](README.md#prerequisites)).

```bash
wasm-pack build rustpad-wasm
# On a fresh dev volume, export ADMIN_PASSWORD as described in README.
docker compose -f docker-compose.dev.yml up --build   # → http://localhost:5173
```

The frontend hot-reloads. Re-run with `--build` for Rust backend edits; rebuild
the host WASM package for WASM edits. The first image build takes longer than
subsequent cached builds.

To build natively instead, you need a Rust toolchain with a C compiler/linker,
[`wasm-pack`](https://rustwasm.github.io/wasm-pack/), the
`wasm32-unknown-unknown` target, and Node.js:

```bash
(cd rustpad-wasm && wasm-pack build)   # WebAssembly OT core
npm ci && npm run build                # frontend, locked dependencies
cargo run --release --manifest-path rustpad-server/Cargo.toml
```

## Making a change

1. **Fork** the repo and create a branch off `main` (`git switch -c fix/thing`).
2. Make your change. Keep it focused — one logical change per PR.
3. Run the checks locally before pushing:
   ```bash
   cargo test --locked --lib --tests --manifest-path rustpad-server/Cargo.toml
   node --experimental-strip-types --test "scripts/*.test.mjs" "tests/*.test.mjs"
   npm run check
   npm run build
   ```
   Use Node.js 22.14 or newer and the built WASM package plus locked npm
   dependencies. CI runs both backend unit and integration tests and the
   focused frontend tests, typecheck, and production build.
4. Open a pull request against `main`. Describe **what** changed and **why**.
   Link any related issue.

CI (see `.github/workflows/test.yml`) runs the same checks on every PR and must
pass before merge.

## Style & commits

- Configure your own Git author name and an email address verified on your
  GitHub account; a GitHub-provided noreply address is recommended for privacy.
  Never use another contributor's identity. If signing commits, sign with
  your own key; never fabricate a signature or claim a commit is verified
  when it is not.
- Match the style of the surrounding code; the repo has `.prettierrc` and
  `.editorconfig` — respect them.
- Write commit subjects in the imperative mood, scoped where it helps
  (`auth: …`, `chat: …`, `ci: …`). Explain non-obvious *why* in the body.
- Keep commit messages focused on the change; avoid boilerplate tool branding or
  AI-generated footers. Preserve truthful co-author attribution and any
  applicable disclosure requirements, including in the PR description.
- Prefer the smallest change that solves the problem. Delete more than you add
  where you can.

## Reporting bugs & requesting features

Use the issue templates under **Issues → New issue**. For anything
security-sensitive, do **not** open a public issue — see
[SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contributions are licensed under the same
[MIT License](LICENSE) that covers this project.
