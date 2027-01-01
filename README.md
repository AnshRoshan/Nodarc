# Nodarc

<p align="center">
  <img src="docs/brand/nodarc-readme.svg" width="100%" alt="Nodarc: your people, your space, your server. A fictional illustrated collaboration workspace with chat and shared files.">
</p>

<p align="center"><strong>Open-source, self-hosted collaboration for teams.</strong><br>Chat, shared files, whiteboards, spreadsheets and collaborative editing, in one workspace you run.</p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> &nbsp; · &nbsp;
  <a href="https://github.com/AnshRoshan/Nodarc/pkgs/container/nodarc"><strong>Docker package</strong></a> &nbsp; · &nbsp;
  <a href="DEPLOY.md"><strong>Deployment</strong></a> &nbsp; · &nbsp;
  <a href="https://anshroshan.github.io/Nodarc/"><strong>Static showcase</strong></a> &nbsp; · &nbsp;
  <a href="SECURITY.md">Security</a>
</p>

<p align="center">
  <a href="https://github.com/AnshRoshan/Nodarc/releases/tag/v0.1.0-preview.1">0.1.0 Preview 1</a> &nbsp; · &nbsp;
  <a href="https://github.com/AnshRoshan/Nodarc/actions/workflows/ci.yml">Image builds</a> &nbsp; · &nbsp;
  <a href="https://github.com/AnshRoshan/Nodarc/pkgs/container/nodarc">Linux/amd64</a> &nbsp; · &nbsp;
  <a href="LICENSE">MIT license</a>
</p>

Built on [Rustpad](https://github.com/ekzhang/rustpad)'s operational transformation (OT) engine, Nodarc adds organizations, group chat, direct messages and scoped collaboration tools to an authenticated self-hosted workspace. No public sign-up or external account required. The server is trusted infrastructure, **not an end-to-end encrypted service**. Read the [security boundary](#security-boundary) before deploying.

## Quick start

The [Nodarc Docker package](https://github.com/AnshRoshan/Nodarc/pkgs/container/nodarc)
is public on GitHub Container Registry (GHCR); the first verified [preview release](https://github.com/AnshRoshan/Nodarc/releases/tag/v0.1.0-preview.1) (December 31, 2026) is
available without registry sign-in. Choose the pinned digest in the successful
[release workflow](https://github.com/AnshRoshan/Nodarc/actions/runs/52924791242).
The [independent anonymous-pull smoke test](https://github.com/AnshRoshan/Nodarc/actions/runs/52941142576)
also passed. Future approved releases are linked from [build-image](https://github.com/AnshRoshan/Nodarc/actions/workflows/ci.yml).

> [!IMPORTANT]
> This fresh-install example requires a Linux/amd64 Docker host, Docker Engine
> server **28 or newer**, default bridge networking, and Bash (on Windows, use
> Docker-integrated WSL 2). It binds only to localhost. For team access or an
> internet-facing server, use the [HTTPS deployment guide](DEPLOY.md). For upgrades,
> keep the existing volume, mounts, configuration and data key; rehearse backups first.

```bash
docker version --format '{{.Server.Version}}'
unset IMAGE_TO_RUN
export NODARC_IMAGE=ghcr.io/anshroshan/nodarc@sha256:435cc8aebbfd5ae11701211f53568666f17506faa93d7005b8fab944a249ac84

docker pull --platform linux/amd64 "$NODARC_IMAGE" &&
  IMAGE_TO_RUN=$(docker image inspect --format '{{.Id}}' "$NODARC_IMAGE")
```

Continue only after the pull succeeds. Choose a unique initial owner password
(12 characters minimum, at most 72 UTF-8 bytes); enter it without saving it in
shell history. Use a new volume for a fresh install.

```bash
read -rsp 'First owner password: ' ADMIN_PASSWORD; echo
export ADMIN_PASSWORD
: "${ADMIN_PASSWORD:?export the first owner password before starting}" &&
docker run -d --name nodarc --pull=never --restart unless-stopped \
  -p 127.0.0.1:3030:3030 -v nodarc-data:/data \
  -e ADMIN_PASSWORD "${IMAGE_TO_RUN:?select an image first}"
```

Open [localhost:3030](http://localhost:3030) and sign in as the initial owner
`admin`. Enable 2FA, create an organization, invite members and protect your
data key and backups using the [first team setup](#first-team-setup). Docker
administrators can inspect the container environment; after first login the
bootstrap variable can be removed by recreating the container with the same
data volume. See [Configure](#configure).

### Find the right guide

| I want to… | Start here |
| --- | --- |
| Install locally or build from source | [Self-hosted install](#run-it-self-hosted) |
| Run on my own domain with HTTPS | [Deployment guide](DEPLOY.md) |
| Install the web app on my device | [Installable web app](docs/installable-web.md) |
| Upgrade, back up or restore an existing instance | [Upgrade](DEPLOY.md#updating) · [Backups](DEPLOY.md#5-backups-and-in-app-maintenance) |
| Understand the security model | [Security boundary](#security-boundary) · [Security reporting](SECURITY.md) |
| Work on Nodarc | [Developer setup](#build-without-docker) · [Contribute](CONTRIBUTING.md) |

## One workspace, many ways to work

- **Converse:** group chat, direct messages, replies and searchable conversations.
- **Create:** multi-user document editing, whiteboards and spreadsheets.
- **Organize:** shared workspaces, scoped membership, file management and exports.
- **Operate:** self-hosted SQLite storage, controlled accounts and Docker deployment.

## Local showcase and demo

Open the [static product showcase](https://anshroshan.github.io/Nodarc/) or
[try the interactive fictional demo](https://anshroshan.github.io/Nodarc/demo.html).
The demo runs in your open browser tab with sample data, without an account,
backend connection or live teammate synchronization. Changes disappear on reset
or reload. [Build and preview the showcase locally](docs/site/README.md) if preferred.
For real sign-in, team data and collaboration, [run the authenticated app](#run-it-self-hosted).

Nodarc builds on Rustpad and the Cortex codebase. See the
[license](LICENSE) and [source provenance](PROVENANCE.md).

## What makes Nodarc different

- **Closed by default.** No public signup. A default owner is created on first
  run. The owner and organization admins can provision accounts or invite new
  members within their scope. Workspace data routes (including documents and
  collaborative sockets) require a valid session.
- **Roles and scope.** The owner (`root`) can manage all orgs, accounts,
  groups, workspaces and chat. Org admins manage accounts, memberships and
  moderation **only within their own org**; they cannot assign users to another
  org or change the owner account. Members can create, edit, upload and download
  files in workspaces they can access; only a workspace/group manager can delete,
  merge or move a workspace.
- **Files and backups.** Download one file, a selected set or a folder as a ZIP,
  or export/import a whole workspace. Cut/copy/paste and drag files or folders
  between accessible workspaces; conflicts are numbered, never overwritten.
  Merge workspaces atomically, retaining files and their collaborative content.
  The owner can export/import the whole instance from the Data tab.
- **Multi-file, multi-user.** Each file is its own OT document; many users edit
  the same file in real time with live cursors.
- **GitHub references in chat.** Type `repo:example/project`,
  `pr:example/project#42` or `issue:example/project#42` to share a
  [click-only reference with GitHub shortcuts](docs/chat-references.md).
- **SQLite** for users, sessions, workspaces, files and document content. File
  and workspace deletion removes control-database references transactionally;
  unreferenced document content and storage objects are cleaned up afterward.
  This is logical deletion, not secure erasure of storage or backups (see the
  [deletion and data-key limits](DEPLOY.md#what-deleting-an-organization-destroys)).
  The Rust app does
  daily housekeeping (session/orphan/audit pruning, WAL checkpointing and
  conditional VACUUM) in Docker or a bare-metal installation. The owner can
  run **Settings → Storage → Compact now** at any time.

## Security boundary

Use HTTPS for network access; plain HTTP is for local loopback testing only.
The browser adds P-256-derived authenticated encryption to chat and live-edit
frames, but the Nodarc server decrypts those payloads. This is **not end-to-end
encryption** or post-quantum cryptography. Trust the server and its operators.

Chat messages, document text and default inline uploads are stored without
application-level at-rest encryption. Optional filesystem object sealing with
`BLOB_BACKEND=fs` seals new binary upload and chat attachment objects or refuses
the write; existing inline and legacy unsealed objects can remain unencrypted.
It does not cover the entire database. Application ZIP exports contain sensitive
plaintext content; store backups using independently managed encryption. See
the [deployment guide](DEPLOY.md#what-deleting-an-organization-destroys) for the
data-key limits.

Keep deployment secrets, SQLite databases, data-key sidecars and private
exports outside the source checkout and Docker build context. Git and Docker
ignore common local artifact names, including nested environment/key/database
files, but this is not a secret scanner and cannot protect arbitrary custom
paths. Supply configuration at runtime and mount persistent storage separately.
Public environment examples should contain placeholders only.

## Prerequisites

For a Docker deployment, only the host needs Docker Engine/Desktop with Compose v2.
The Docker commands below use Bash. On Windows, use Bash inside a [Docker-integrated
WSL 2 Linux distribution](https://docs.docker.com/desktop/features/wsl/), not PowerShell. Teammates just need a browser and the
trusted HTTPS address of the team's instance.
For the documented private plain-HTTP installs and restore rehearsals using
published loopback ports, use Docker Engine server **28 or newer** with the
default bridge networking. Check the server version with
`docker version --format '{{.Server.Version}}'`. Older Docker releases can
expose localhost-published ports to machines on the same layer-2 network segment
(see [Docker's port-publishing warning](https://docs.docker.com/engine/network/port-publishing/)).
Do not use the loopback HTTP examples on an older Engine.

The following host toolchain is only needed for native builds or the dev loop:

- Rust toolchain (`rustup`) **with a C compiler/linker** — on Windows install
  the "Desktop development with C++" workload (provides `link.exe`); SQLite and
  crypto crates compile C.
- `wasm-pack` (`npm i -g wasm-pack`) and the `wasm32-unknown-unknown` target
  (`rustup target add wasm32-unknown-unknown`).
- Node.js + npm.

## Configure

A new database requires an operator-chosen `ADMIN_PASSWORD` (at least 12
characters, at most 72 UTF-8 bytes). There is no built-in password. The owner
username defaults to `admin`; set `ADMIN_USERNAME` to choose another. For a
first start from Bash, read a unique password from your password manager
without putting it in the command or shell history:

```bash
read -rsp 'First owner password: ' ADMIN_PASSWORD; echo
export ADMIN_PASSWORD
```

Docker administrators can inspect a container's environment. After first login
you may recreate the container without the bootstrap variable, **keeping the
same data volume**. A populated database does not need these settings; changing
them does not reset anyone's account. Upgrades do not rotate older passwords.
If your instance still uses a previously shipped default, change it in
Settings → Security.

`.env` also controls `SQLITE_URI` (defaults to `sqlite://authpad.db`) and
`PORT`. Everyone (owner and users) can change their own username and password
from Settings. See [first team setup](#first-team-setup) to add accounts.

## Run it (self-hosted)

Nodarc runs on your own Linux/amd64 Docker host: one container, one data
volume, no external account or database to provision. Start on localhost
first. Choose **one** image source below; both use the same run command.

**Published image (no checkout or build).** Visit the [public GHCR package](https://github.com/AnshRoshan/Nodarc/pkgs/container/nodarc)
and choose a **manually published release** in [Actions → build-image](https://github.com/AnshRoshan/Nodarc/actions/workflows/ci.yml)
for the revision you want. The [quick start](#quick-start) includes a pinned, verified release. Ordinary green builds validate the image but do not
publish it. First-time package preparation is not a public release either
(see the [publisher guide](DEPLOY.md#validate-or-publish-a-container-image)).
Use this route only if the release summary reports a publicly readable image. Copy the full
`ghcr.io/anshroshan/nodarc@sha256:…` reference, not the moving `latest` tag:

```bash
unset IMAGE_TO_RUN
read -rp 'Paste the public image reference from the workflow: ' NODARC_IMAGE
[[ "$NODARC_IMAGE" =~ ^ghcr\.io/anshroshan/nodarc@sha256:[0-9a-f]{64}$ ]] &&
  docker pull --platform linux/amd64 "$NODARC_IMAGE" &&
  IMAGE_TO_RUN=$(docker image inspect --format '{{.Id}}' "$NODARC_IMAGE")
```

**Build from source instead.** If there is no verified public image yet, use
a clean checkout of the reviewed commit. On a small machine, use the
[offline image handoff](DEPLOY.md#install-a-reviewed-image-on-a-small-host-without-a-registry)
instead of compiling on the deployment host.

```bash
unset IMAGE_TO_RUN
docker build --platform linux/amd64 -t nodarc:local . &&
  IMAGE_TO_RUN=$(docker image inspect --format '{{.Id}}' nodarc:local)
```

**First start.** Use a fresh Bash shell for the steps above. Only continue
after the chosen pull or build succeeds. Set the [first owner password](#configure)
in that same shell, then run:

```bash
: "${ADMIN_PASSWORD:?export the first owner password before starting}" &&
docker run -d --name nodarc --pull=never --restart unless-stopped \
  -p 127.0.0.1:3030:3030 -v nodarc-data:/data \
  -e ADMIN_USERNAME -e ADMIN_PASSWORD "${IMAGE_TO_RUN:?select an image first}"
```

Open [localhost:3030](http://localhost:3030) and sign in as `admin` (or your
chosen username). On a remote private server, use an
[SSH loopback tunnel](DEPLOY.md#install-a-reviewed-image-on-a-small-host-without-a-registry);
do not expose the plain HTTP port. Public HTTPS is [optional](#with-your-own-domain--automatic-https-optional).

This example is for a **fresh** installation. The named volume keeps the
database, data key and default file storage across container replacements.
The fresh Nodarc volume is empty on first boot and does not import data from
an earlier Cortex installation. Never mount a Cortex data volume for this
fresh-start review. To run Nodarc alongside Cortex on the same host, use
`-p 127.0.0.1:3031:3030` **instead of** the port mapping above, keep the
distinct `nodarc` container and `nodarc-data` volume, and open
[localhost:3031](http://localhost:3031). Use another unused loopback port if
3031 is already taken. This leaves the old deployment and its data intact.
When upgrading an existing Nodarc instance, keep its exact volume, custom
mounts and configuration, not a new example volume. To move existing data,
make a protected backup and rehearse the restore separately before switching.
Follow the
[upgrade and backup guide](DEPLOY.md#updating). Never use `docker compose down -v`
to update a team installation.

### Check readiness

On a version that includes this endpoint, from the Docker host of the
loopback-only instance use `curl --max-time 3 -i http://127.0.0.1:3030/api/ready`.
For an HTTPS instance, use its actual HTTPS address with `/api/ready`.
An HTTP 200 with body `ready` means a small read of the control database
succeeded; 503 with body `not ready` means storage is busy or the read failed.
The response is not cached and contains no user, workspace, version or
configuration details. HEAD is also supported (no body).

This is **read readiness**, not liveness, a writeability check, tenant-storage
validation, a sign-in check or an upgrade/restore verification. A brief
service-unavailable response during normal maintenance can be expected; use
a moderate probe interval (for example 30 seconds) and require repeated
failures before alerting. Do not automatically restart the server on a single
503. The Docker image runs this control database probe on loopback every 30 seconds
against the app's configured `PORT` (3030 by default), including when Caddy
fronts the app. It allows a 60-second startup grace period and marks the
container unhealthy after three consecutive failures. Inspect its health
with `docker ps` or `docker inspect --format '{{.State.Health.Status}}' nodarc`
(replace the container name if necessary). This requires an image with the
health check built in. A later successful probe can restore healthy status;
Docker's normal standalone restart policy does not restart a running container
solely because it is unhealthy. The check does not probe Caddy, certificate
validity or external routes, and does not use a network proxy or follow
redirects. For those checks, use the actual HTTPS address separately.

### First team setup

1. Sign in as the first owner and enable two-factor authentication in Settings
   → Security. Protect the data key and an owner recovery procedure.
2. In the owner console, open **Organizations** and create an organization.
3. For each new ordinary member, open **Accounts → Organization account
   invitations**, choose the organization, and select **Refresh pending
   invitations**. An org admin can instead use **Settings → Org members** for
   their own organization. On the trusted instance over HTTPS (or HTTP
   loopback for same-machine testing), enter the new login username, select
   **Create invitation link**, then **Copy private link**. Share it only with the
   intended recipient; Nodarc does not send email. The link works once and
   expires within 24 hours, or sooner if revoked or the instance restarts.
4. The recipient opens the link on that trusted instance, selects **Preview
   invitation**, and checks the username and team. They enter a display name
   and choose their own password, then select **Create invited account** and
   **Continue to sign in** to sign in normally. This does not grant admin
   access or join a group. For direct provisioning, including accounts that
   need org-admin access, use **Accounts → Provision account**. Share any
   initial credentials privately and have recipients change them.
5. Enter the organization and create groups and workspaces. Add the intended
   members; personal and restricted group spaces are not company-wide. Check
   access using a regular member account before sharing workspace content.
   [Group invitations](docs/group-invitation-ui.md) are separate and are for
   existing accounts in the organization.
6. Export a protected backup from the owner console and rehearse a restore on
   an isolated installation (see [DEPLOY.md](DEPLOY.md#5-backups-and-in-app-maintenance)).

### With your own domain + automatic HTTPS (optional)

For a single prebuilt image without Compose, use the
[single-container HTTPS instructions](DEPLOY.md#fresh-box-from-zero), using
your verified local image ID. Do not publish port 3030.

Alternatively, from a source checkout, `docker-compose.prod.yml`
adds a separate Caddy service which proxies to `nodarc-app:3030` on the private
Compose network and obtains a TLS certificate for `DOMAIN`. No real
domain? Point at your server's IP via sslip.io (e.g. `203.0.113.9.sslip.io`):

```bash
unset NODARC_IMAGE                  # explicitly select the local source build
export DOMAIN=203.0.113.9.sslip.io  # replace with your actual domain
docker compose -f docker-compose.prod.yml config --quiet
docker compose -f docker-compose.prod.yml up --build -d
```

`COOKIE_SECURE=1` (already set there) makes the session cookie HTTPS-only. Plain
`docker run` above works over HTTP with no domain and no Caddy. Full server
walkthrough: DEPLOY.md.

### Local development using Compose

```bash
unset NODARC_IMAGE             # source build, not a registry digest
docker compose up -d --build   # http://localhost:3030
```

If you already pulled the verified digest above, export `NODARC_IMAGE` and use
`docker compose up -d --no-build` instead. Both Compose modes use the same
project-scoped volume if the project name and directory stay the same. This is
**not** the literal `nodarc-data` volume used by standalone `docker run`.
For side-by-side review with Cortex, keep the default Nodarc project
(`nodarc-local`) and use `NODARC_HTTP_PORT=3031` before the `docker compose up`
command; the app remains bound to loopback. Do not set the Compose project
or volume to those of the old deployment.

### Dev loop (hot-reload, for hacking on Nodarc)

Build the host WASM package first with the documented Rust/wasm-pack toolchain.
The Vite frontend consumes it from the mounted checkout.

```bash
wasm-pack build rustpad-wasm
# Export ADMIN_PASSWORD as above on the first dev startup.
docker compose -f docker-compose.dev.yml up --build   # → http://localhost:5173
```

Frontend edits hot-reload. Re-run with `--build` after backend edits, and rebuild
the host WASM package after WASM edits. Stop the other local containers first:
all use port 3030. Use `docker compose ... stop` or `down` without `-v` to retain
data. The dev Compose project has its own named volume.

## Build without Docker

```bash
(cd rustpad-wasm && wasm-pack build)   # WebAssembly OT core
npm ci && npm run build                # frontend, locked dependencies
cargo run --release --manifest-path rustpad-server/Cargo.toml
```

Requires a Rust toolchain with a C compiler/linker (on Windows: the VS "Desktop
development with C++" workload), `wasm-pack`, and the `wasm32-unknown-unknown`
target.

## Tests

CI runs backend unit and integration tests (including scoped collaboration,
SQLite maintenance, and archive recovery), frontend focused tests, TypeScript
checks, and the production build. With the WASM package and npm dependencies
installed as shown above, run:

```bash
cargo test --locked --lib --tests --manifest-path rustpad-server/Cargo.toml
node --experimental-strip-types --test "scripts/*.test.mjs" "tests/*.test.mjs"
npm run check
npm run build
```

**Backups:** never copy a live SQLite `.db` alone in WAL mode. The owner console
has **Data → Export everything** (contains sensitive data, password hashes and
sealed 2FA data; protect it and retain the data key securely). For a consistent
whole-volume backup and isolated restore, see [DEPLOY.md](DEPLOY.md). The built-in
daily maintenance is not a backup.

## Product information

[About, privacy, terms, licensing, security, accessibility and support](PRODUCT-INFORMATION.md).
