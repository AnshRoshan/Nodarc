# Deploying Nodarc

> For a fresh private local install, follow the [quick start](README.md#quick-start)
> and pull the verified image from the [public GHCR package](https://github.com/AnshRoshan/Nodarc/pkgs/container/nodarc),
> or [build from source](README.md#run-it-self-hosted). This guide covers HTTPS and existing data volumes.
>
> For the documented plain-HTTP installations and restore rehearsals that
> publish a loopback host port, use Docker Engine server **28 or newer** with
> the default bridge networking. Check the server version with
> `docker version --format '{{.Server.Version}}'`. Older engines can expose
> localhost-published ports to machines on the same layer-2 network segment
> (see [Docker's port-publishing warning](https://docs.docker.com/engine/network/port-publishing/)).
> Do not use these private HTTP examples on an older Engine.

The production Compose stack runs Nodarc (SQLite) and a separate Caddy
proxy, which reaches Nodarc at `nodarc-app:3030` on the private Compose network. The
single-container alternative below runs Caddy inside the app image and uses
loopback. Caddy can obtain and renew HTTPS certificates when DNS and ports are
correctly configured.
Works with a real domain (e.g. `your-domain.example`) or, with no domain, sslip.io
which maps `<ip>.sslip.io` to your IP automatically. The URL is set via `DOMAIN=`.

A fresh install uses a separate Nodarc project and volume; it does not
discover, rename or attach an existing Cortex deployment. Never point a first
run at your only copy of an existing database. Before moving data, preserve the
original configuration, key and mounts, back up the complete stopped
installation, and rehearse the restore in isolation. For side-by-side review
on one host, follow the [private local quickstart](README.md#run-it-self-hosted)
with an unused loopback host port such as 3031 and a distinct Nodarc data
volume. Do not reuse the original Cortex volume or start another public
HTTPS stack using the same host ports.

## Choose a deployment path

| Deployment | Start here |
| --- | --- |
| First local installation | [Quick start](README.md#quick-start) · [Published GHCR image](https://github.com/AnshRoshan/Nodarc/pkgs/container/nodarc) |
| Public HTTPS on an x86_64 server | [Prepare the host](#1-prepare-your-docker-host-ec2-or-your-own-server) or [single-container HTTPS](#fresh-box-from-zero) |
| Small host; no build or registry access there | [Offline image handoff](#install-a-reviewed-image-on-a-small-host-without-a-registry) |
| Upgrade an existing Nodarc installation | [Updating](#updating) |
| Back up or rehearse data recovery | [Backups and maintenance](#5-backups-and-in-app-maintenance) · [Whole-volume restore](#backup--restore-wal-safe) |
| Maintainer: publish a reviewed image | [Validate or publish a container image](#validate-or-publish-a-container-image) |

The GHCR package contains a smoke-tested Linux/amd64 release. Use its immutable
digest from the approved workflow summary, rather than treating a moving `latest`
tag as a deployment record. Do not use generic examples to replace the actual
configuration of an existing instance. For Docker hosts exposed to other
machines, configure HTTPS; do not publish the backend's plain HTTP port.


## 1. Prepare your Docker host (EC2 or your own server)

- Choose an existing compatible **Ubuntu 24.04** or similar x86_64 host with
  enough RAM, disk and backup space. Cloud compute, disks and IPs may incur charges;
  no paid hosting is required by Nodarc itself.
- For a public HTTPS installation, permit **80** and **443** in your firewall
  or security group. If using SSH, limit **22** to your management network.
- Configure a stable public address if you need a stable public domain.

## 2. Install Docker on the instance

```sh
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker ubuntu   # then log out & back in
```

## 3. Copy the project up

Clone the exact reviewed source revision or transfer a clean source archive
on the server. Do not copy your entire working directory, `.env`, databases,
private keys or local build caches into the deployment.

On an empty database, set a unique `ADMIN_PASSWORD` (12 or more characters,
at most 72 UTF-8 bytes) before starting. The username defaults to `admin`;
`ADMIN_USERNAME` overrides it. Follow the [private first-run setup](README.md#configure).
An existing volume does not require bootstrap settings, and they cannot reset
its accounts. Rotate any legacy default in Settings → Security. Do not publish
an instance until you have verified your owner login over HTTPS.

## 4. Run

```sh
cd nodarc
export DOMAIN=203.0.113.9.sslip.io  # replace with your actual address/domain
docker compose -f docker-compose.prod.yml config --quiet
docker compose -f docker-compose.prod.yml up -d --build
```

Build time depends on the host. Then open your actual `https://` domain.
Caddy needs valid DNS and ports 80+443 open to obtain a certificate.
`config --quiet` validates Compose syntax without printing the interpolated
environment (which may contain a first-owner password); it does not test the
network, TLS, data volume or login. If startup fails, inspect `docker compose
-f docker-compose.prod.yml ps` and the relevant `logs nodarc-app` or `logs nodarc-proxy`
locally. Do not share logs containing private configuration or account data.

### Custom domain (e.g. your-domain.example)

Same command — just point the domain's **A record at the Elastic IP** first,
then set `DOMAIN` to the domain instead of the sslip.io name:

```sh
DOMAIN=your-domain.example docker compose -f docker-compose.prod.yml up -d --build
```

Caddy issues the cert on the first request, so DNS must already resolve to the
box and ports 80+443 must be open. DNS propagation can take a while (up to a day).

## 5. Backups and in-app maintenance

**Do not copy a live `authpad.db` directly.** SQLite uses WAL: recent writes may
still be in `authpad.db-wal`, so `cp` of only the main file can silently omit
data. The owner can download a portable **Data → Export everything (.zip)**
from the console. It includes account password hashes; 2FA seeds travel only in
sealed form, so they are useless to whoever gets the ZIP without also getting the
data key beside the database. Encrypt and protect it anyway — bcrypt hashes are
offline-crackable — and test restoring it on a separate installation.

For a filesystem backup, use a stopped, whole-volume snapshot, not an online
`.backup` of only the control database plus live copies of optional object and
organization directories. Those components must come from one consistent point
in time. The [snapshot runbook below](#backup--restore-wal-safe) provides a
local helper that refuses a running volume, checks archive integrity, and
restores only into a newly allocated volume. It uses the existing local image;
no registry pull, public endpoint or separate backup service is needed.

**One organization can be archived on its own.** The download action on an
organization's row in **Organizations** (root only) produces the same ZIP shape,
scoped to that tenant: the accounts that archive needs to be signable-into, its
groups, workspaces, files, documents, chat, and the content of its uploads and
pastes. Two consequences. That archive holds the tenant's content **decrypted**,
because a restoring install has never seen this instance's organization keys and
sealed bytes in an archive would be bytes nobody can ever read again — so treat the
file as the plaintext it is. And it restores only onto an instance holding **no
other organization**: importing replaces everything, and renumbering the archive's
row ids to sit beside an existing tenant is how one organization ends up inheriting
another's rows, so the server refuses the mismatch and names the organizations in
the way. **Data → Export everything** remains the artifact for a whole-instance
restore, and it is the one to export for in-app portable backups.

An export containing a nonempty group purpose uses portable archive format 5.
Restore it with a build that supports that format: earlier readers supporting
only formats 1–4 reject it rather than silently dropping the purpose. Exports
with no group purposes keep their previous format and compatibility.

All supported portable archive formats carry binary file and pasted-image
content in `manifest.json` as standard base64 strings in the corresponding
`file_blob.data` and `chat_image.data` fields. The empty string represents an
empty byte sequence; a missing field, JSON null, number, object, array or
invalid base64 is not an empty file. Portable rows contain no install-local
object references: `storage_key` may be omitted (legacy) or null, but must not
name an object. Import validates these fields before replacing data or
publishing stored objects, identically for inline and filesystem destinations.
The destination's existing content/key placement still applies. This is a
binary-content contract within the existing versioned archives, not a new
archive version or PostgreSQL compatibility statement.

### What deleting an organization destroys

With `BLOB_BACKEND=fs`, new binary file contents and chat attachments are sealed
using their owning organization's data key; unavailable keys or failed object
writes refuse the operation rather than store plaintext. The keys live in the
`org_keys` table, wrapped by the master data key, and the sealed object names
record their organization (`o<org>-<hash>`). Existing inline and legacy unsealed
objects can remain unencrypted. Chat message bodies and document text are
stored in database rows without application-level encryption at rest. Treat the
whole data volume and its snapshots as sensitive.

Cross-organization binary copies, moves and workspace merges/reparenting that
would retain another organization's key are refused in fs mode. An authorized
user may explicitly download and upload into the intended destination instead.

Deleting an organization removes its key row in the same transaction that
removes its rows. Objects are then unlinked as cleanup. For sealed objects,
removing the only accessible copy of their key destroys recoverability, not
existence. This is neither secure erasure of unsealed bytes nor deletion of
prior backups. The difference matters three times over:

- **A backup taken before the deletion resurrects the content.** Restore an older
  control database together with its `blobs/` and its `.key` and everything that was
  shredded is readable again. If a tenant's data has to be *gone*, the archives that
  predate the deletion have to go too; crypto-shredding is not a way of deleting
  backups you no longer hold.
- **`<database>.key` protects more than 2FA now.** Losing it no longer only breaks
  authenticator enrolments — sealed organization objects cannot be unsealed
  without it. Back up the original master key securely and separately; moving
  a database with sealed objects to a new host without that key leaves those
  objects unreadable. Do not set
  `CORTEX_DATA_KEY` to a different value on an install that already has sealed
  objects, and do not let an existing `<database>.key` go missing in favour of the
  environment variable.
- **A read that fails after a deletion is the shred working.** Content whose key is
  gone reports that the organization's data key is missing; it does not return an
  empty file, and a read never creates a key as a favour. A blank download would be
  the same data loss with the failure hidden — so that error on a file you did not
  delete is a clue about the key, not about the file.

Successful object sealing costs one thing that was previously free: bytes are
encrypted with a fresh random nonce, so identical bytes stored twice are now
**two objects**. A valid sealed file copied within its owning organization can
still share one authenticated object by reference; a new copy of legacy inline
or unsealed content is sealed in fs mode. The space that value-dedup used to
absorb is real now.
The console's byte figures are the content's own length, so disk usage runs ahead of
them by that framing and those copies. An install on the default inline backend
(`BLOB_BACKEND` unset) does not seal upload objects or mint organization keys
for them. Row deletion is logical deletion, not a secure erasure guarantee.

A backup schedule is optional and **not** needed for database cleanup. The Rust
server runs maintenance itself (five minutes after startup, then every 24 hours):
prunes expired sessions/orphans/old audit entries, checkpoints WAL and VACUUMs
when enough space is reusable. Set `CORTEX_AUDIT_RETENTION_DAYS` (default 180)
to tune audit history. The owner can force a run from **Settings → Storage →
Compact now**; no cron, sidecar, or Docker-specific script is required.

Housekeeping runs on the same database connection the application answers
requests from, and that is deliberate: moving the long statements to a second
connection was tried and measured, and it is worse — a `VACUUM` started there
succeeds while an application transaction that had already read is still open,
and that transaction's next write is never answered at all. What changed instead
is how much of a pass a request can be stuck behind: every statement is now
separately short and separately interruptible, and one refusing to run is a
**deferral that is logged**, retried on the next tick, not a failed pass. A
request can therefore wait behind one statement, never behind the whole sweep.

One residual is worth stating plainly, because it is the reason for the knob
below: `VACUUM` rewrites the whole live database and cannot be interrupted, so on
an install that has grown it remains the single thing a sign-in can queue behind
for seconds. Two consequences to know before filing a bug: **`VACUUM` can be
reported as not-compact** while the server is busy, which is the intended
priority, and a grown install can be told to stop trying in place —
`CORTEX_VACUUM_MAX_DB_MB` is the size above which an unattended pass leaves the
file alone (audit history and WAL checkpointing are unaffected). Unset, which is
the default, it bounds nothing and every pass compacts when the free pages
justify it; a forced **Compact now** ignores it.

## Updating

For an existing installation, record the exact image ID, Compose project,
mounted volume names, configuration and domain. Stage a **new, reviewed**
image first. The [isolated smoke check](#smoke-test-a-local-image-before-stopping-your-current-instance)
can exercise it without touching team data. Keep the old image, stop the app
and take a [whole-volume backup](#backup--restore-wal-safe) before allowing
a new version to open the database. A tag or an older image alone cannot undo
a database migration.

For the production Compose example, use the same project and configuration
as before. After the new image is locally available, select its verified
digest or local tag and start with
`docker compose -f docker-compose.prod.yml up -d --no-build`. Verify HTTPS,
owner login and existing workspace data before retiring older images. Do
not remove volumes, automatically prune rollback images, or use another
Compose project name as an upgrade.

## Using an independently verified image (optional)

The normal setup builds this checkout. On a smaller machine, you can instead
load an image built from the reviewed commit, or use a published image after
checking its source, digest and registry access. A public repository does not
guarantee that its package has been published or that the package is public.
For a registry deployment, pull the verified digest explicitly and export
`NODARC_IMAGE` with that same digest. Then start the production stack with
`docker compose -f docker-compose.prod.yml up -d --no-build` and the same
volume and domain configuration. A fresh volume still requires `ADMIN_PASSWORD`.
No image from a previous repository is selected automatically. The canonical
Nodarc publisher and its registry smoke use `ghcr.io/anshroshan/nodarc` only.

### Validate or publish a container image

A push to `main` builds the Linux/amd64 image and boots it twice with fresh
databases. It checks the signed-out page through Caddy and in direct HTTP
mode, then verifies each container's TERM exit status.
It does **not** log in to GHCR or publish a package. The same check can run
manually under **Actions → build-image → Run workflow**, with both
`publish` and `prepare_package` unchecked. A successful check does not mean
that revision can be pulled.

First check that the reviewed revision passed **test** and **CodeQL**.
If the GHCR package does not exist yet or needs first-time visibility setup:

1. From **build-image → Run workflow**, select `main`, check
   `prepare_package` only, and leave `publish` unchecked. This builds and
   smokes the image and pushes its full-commit revision tag to create or
   prepare the package. The summary reports the observed manifest digest;
   it does **not** verify public access or update `latest`.
2. As the package owner, open **Packages → nodarc → Package settings** and
   confirm the package visibility is **Public** (change it to Public if
   necessary for the intended public release). The workflow does not change
   package visibility.
3. Start a **fresh** `main` dispatch with `publish` checked and
   `prepare_package` unchecked. Do not enable both options.

When the package is already public, use step 3 directly. Publication builds
and smokes its own image, then pushes the exact tested local image ID under
a full-commit revision tag. This tag is mutable; only a content digest is
immutable. The package-setup and later release builds may have different
digests. Publication verifies its own registry manifest by exact digest
with anonymous pull access before promoting `latest`. Install by the
digest in the successful **publication** summary, never the package-setup
digest or a moving tag. This check does not download the published layers
or deploy a production instance.

To retry setup or publication, start a **fresh dispatch**. Re-running an
old job could otherwise move a tag back to an earlier revision.

If login succeeds but the push reports `permission_denied: write_package`,
the package owner must grant the repository **Write** under the existing
package's **Package settings → Manage Actions access** (or equivalent
inherited access). For anonymous installation, the package must also be
public. See [GitHub's package access documentation](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility).
Both package-writing jobs use only the built-in GitHub token and do not
change those settings. Until the public release succeeds, use the source or
offline route.

### Verify public image installation after publishing

After the image workflow reports the exact public digest, run the manual
**Actions → registry-release-smoke** workflow in the source repository
on main with that bare `sha256:...` digest. This disposable hosted-runner test
pulls the image anonymously with no inherited Docker credentials and then
tests the same immutable local image in two modes:

- Embedded Caddy in a network-none container, using its internal HTTP
  loopback address.
- Direct app HTTP as in the private first-run command, using Docker's normal
  bridge and an automatically allocated host port **bound only to IPv4
  loopback**. This path checks the requested and active mapping and makes the
  page and sign-in requests from the runner host. It does not expose a public
  port or follow redirects. It requires Docker Engine 28 or newer because
  earlier releases had a localhost-port isolation issue.

Each mode gets a separate freshly generated volume and synthetic owner,
then stops and recreates the container with no bootstrap environment to
check the same owner can sign in again. A forced shutdown, missing binding,
failed login or failed cleanup fails the check. The direct mode uses normal
bridge networking; it does not test an outbound firewall or remote-host
isolation empirically. The smoke does not use real accounts or volumes,
verify TLS, LAN/WAN access, editor flush or production data migrations.
No live service is deployed.

### Install a reviewed image on a small host without a registry

On a 4 GB RAM or low-disk host, building the Rust, WASM and web stages locally
can be the bottleneck. Prefer a reviewed Linux/amd64 image built on a larger
machine. There is no need for a public package, GitHub Container Registry
credentials, a paid builder or a Docker build on the target host. This is an
installation option, not a measured minimum hardware requirement.

On the trusted build machine (a Linux Bash shell with `gzip` and
`sha256sum`), run these commands from the reviewed checkout. Create a fresh export directory outside the Docker build context.
Record the completed image
ID/platform and archive SHA-256 through a trusted channel; transfer only the
archive from a successful build, not an earlier file from a failed attempt.

```bash
set -o pipefail
umask 077
EXPORT_DIR=$(mktemp -d "$HOME/nodarc-image-export.XXXXXXXX") &&
  docker build --platform linux/amd64 -t nodarc:local . &&
  docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' nodarc:local &&
  docker image save nodarc:local | gzip > "$EXPORT_DIR/nodarc-local.tar.gz" &&
  sha256sum "$EXPORT_DIR/nodarc-local.tar.gz"
```

Optionally run the [isolated smoke check](#smoke-test-a-local-image-before-stopping-your-current-instance)
with the recorded image ID on the build machine before transferring it. Copy the
archive to the target host over your existing trusted transfer method. Allow
disk space for both the compressed archive and the loaded image; inspect
`df -h` and `docker system df` locally rather than automatically pruning
images or volumes.

On the target host, set the values below to the exact records from your trusted
build machine (not a checksum or image ID supplied by an untrusted archive).
Use a Docker-authorized Bash shell on a compatible Linux/amd64 host. Stop if
the checksum, load or ID/platform check fails.

```bash
EXPECTED_ARCHIVE_SHA256='REPLACE_WITH_REVIEWED_ARCHIVE_SHA256'
EXPECTED_IMAGE_ID='sha256:REPLACE_WITH_REVIEWED_IMAGE_ID'
printf '%s  %s\n' "$EXPECTED_ARCHIVE_SHA256" nodarc-local.tar.gz | sha256sum -c - &&
  docker image load --input nodarc-local.tar.gz &&
  test "$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' nodarc:local)" = "$EXPECTED_IMAGE_ID linux/amd64"
```

For a **fresh private installation** only, with an unused container name and
data volume, configure the first owner password in this shell as described in
[Configure](README.md#configure). Start the exact verified image ID without a
registry pull or compilation:

```bash
test "$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$EXPECTED_IMAGE_ID")" = "$EXPECTED_IMAGE_ID linux/amd64" &&
  docker run -d --name nodarc --pull=never --restart unless-stopped \
    -p 127.0.0.1:3030:3030 -e ADMIN_USERNAME -e ADMIN_PASSWORD \
    -v nodarc-data:/data "$EXPECTED_IMAGE_ID"
```

Inspect `docker ps --filter 'name=^/nodarc$'` locally and open
`http://localhost:3030` to confirm owner sign-in. On a headless remote host,
use an existing authorized SSH session from your workstation, for example
`ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:3030:127.0.0.1:3030 user@YOUR_HOST`,
then visit that same localhost
address in your workstation's browser. Port 3030 stays bound to the host's
loopback; do not expose plain HTTP to the internet. For public/team access use
the documented HTTPS setup and retain its exact data volume and settings.

In direct HTTP mode, the image includes Tini to forward Docker's stop signal
to the server when no other init is present. You don't need an extra run flag.
An exit status of 143 is consistent with a TERM stop; it does **not** prove
in-flight edits were saved. Finish editing and confirm changes are saved before
stopping for backup.

This fresh-install example does not change an existing deployment. If updating
one, keep its original configuration, named volume and backup; follow the
[update and recovery runbook](#deploy--update-after-ci-is-green-on-main).

### Smoke-test a local image before stopping your current instance

On a host with a **local Docker daemon**, build or load the reviewed
`nodarc:local` image, then run:

```sh
sh scripts/smoke-local-image.sh
# With a previously recorded and verified image ID:
sh scripts/smoke-local-image.sh "$EXPECTED_IMAGE_ID"
```

Passing an expected immutable image ID makes the helper refuse a stale
`nodarc:local` tag before it creates any container.

This checks the signed-out page in both supported startup modes: first through
embedded Caddy on port 8080, then directly on port 3030 without `DOMAIN`. The
direct check also verifies Tini is PID 1 and `/api/ready` reports a readable
control database. Both containers must stop with the expected TERM exit status
(143, not Docker's timeout status 137).

The helper pins the local Unix-socket Docker endpoint, never pulls, and starts
each isolated container from the same exact image ID with its own fresh
database and disposable owner password. Direct mode uses a new anonymous
`/data` volume, removed with its container. Neither mode publishes host ports,
mounts existing data, or connects to external networks. The probes use only
each container's own loopback over HTTP. They don't verify graceful flushing,
certificates, DNS, existing volumes, upgrade migrations, sign-in, collaborative
editing or an actual deployment. Keep your
running instance and its backup intact; a passing check is not a restore drill.

### Run the isolated smoke check on GitHub Actions (optional)

After reviewing a stable commit on `main`, open **Actions → isolated-image-smoke
→ Run workflow**, keep the branch set to `main`, and run it once. This manually
triggered workflow uses a standard GitHub-hosted Ubuntu runner and builds and
loads only the local `nodarc:local` image before running the same smoke helper.
It may reuse the existing build cache; a cold build can take longer. It does
not push an image, log in to a registry, upload an image artifact or touch a
deployment. Do not run it on every pull request.

Check the build and smoke steps in the run associated with the reviewed commit.
A passing result establishes fresh, isolated direct and proxied HTTP startup,
the direct database-readiness response, and the TERM exit statuses above. It is not a TLS test,
a published image, an upgrade/restore rehearsal or a production deployment.

## Keeping a small (t3.micro) box healthy

On very small hosts, local Rust/wasm compilation can exhaust RAM and disk.
Prefer the [reviewed image handoff](#install-a-reviewed-image-on-a-small-host-without-a-registry)
instead of compiling on the server. Building elsewhere avoids the large build
cache on the deployment disk and does not need a registry.

If considering swap for a native build, first inspect `free -h`, `swapon --show`
and `df -h`. Swap is optional for the no-build deployment; don't allocate a
large swap file blindly on a small disk or overwrite an existing swap setup.
Keep enough disk space for the active data volume, its backups, and the
reviewed previous image when updating.

## Two-factor (authenticator app)

Any account can turn on TOTP 2FA from **Account & security** (owner console header
gear, or the account menu in the workspace). The owner can reset a user's 2FA from
the Accounts tab (shield icon) if they lose their phone.

**Owner lost their authenticator (break-glass).** Recovery is host-level
only. Follow [offline owner recovery](#2fa-lockout-recovery): it requires
a matching stopped installation, revokes existing owner sessions and exits
without serving requests. Re-enroll MFA after restarting normally.

## Self-hosted access

A new self-hosted instance needs no external account or licence key. Access to
its features follows the local user's role and permissions, with the usual
request and upload safety limits.

When updating an earlier installation that was explicitly configured with
`CORTEX_LICENCE_PUB` and/or `CORTEX_LICENCE`, preserve its existing settings.
These policies are checked offline; no external service is required.

## Notes

- `COOKIE_SECURE=1` is set in the prod compose (session cookie is HTTPS-only).
- The owner's session is short-lived (12h) vs 7 days for everyone else.
- **The data key.** TOTP seeds are sealed with AES-256-GCM before they are
  stored, so a leaked database file hands out no working second factors. The key
  is `CORTEX_DATA_KEY` (32 bytes, hex or base64) if you set it, and otherwise a
  `<database>.key` file created beside the database on first boot. Set the env
  var on anything you do not fully control, and back the key up separately from
  the database — **if the key is lost, every enrolled account's 2FA stops
  verifying** and must be reset from the owner console (or the break-glass below).
- **Binary content location.** Uploaded files and pasted images live in the
  database by default. Setting `BLOB_BACKEND=fs` seals new uploaded binary
  content in objects under `BLOB_DIR` (default `/data/blobs`), named by
  organization and sealed-content hash. Existing inline content is not
  automatically moved. An invalid or unwritable object directory refuses
  startup, and an unavailable key or failed object write refuses the operation
  rather than storing plaintext inline. Startup also refuses switching to
  inline storage while external objects are referenced. **When you turn this
  on, the object directory becomes part of every backup** — a copy of the `.db`
  alone no longer contains your users' files, though a console ZIP export still
  does. Treat portable exports as sensitive plaintext files; store them securely.
- **Per-organization databases.** `CORTEX_ORG_DBS=1` turns the storage page's
  **Databases** section from "one database" into one row per organization, and
  makes the server create and migrate each tenant's database at boot —
  `CORTEX_ORG_DIR/org-<id>.db` (default `/data/orgs`), or a named shared-cache
  memory database when the control database itself is `sqlite::memory:`. It also
  replicates each organization's member *display* rows into that database, with
  placeholder emails and a password hash that bcrypt can never verify: signing in
  is always a control-plane operation.
  **This flag now moves content.** A document's text lives in its own
  organization's file; the control database keeps the `file` rows and the
  `doc_org` routing index, so `org-<id>.db` is no longer structure without
  substance and **deleting it deletes those documents**. Turning it on at boot
  runs a resumable migration that moves existing rows out of the control file,
  and it only ever moves them forward: there is **no path back to a single
  database**. If you set the flag back off, the server stops looking in
  `/data/orgs` while the control file no longer holds the text, and every
  document opens empty — nothing is destroyed, but nothing is reachable either.
  Turn it back on to see your data again; treat removing the flag as a data
  migration you have not been given a tool for.
- **`/data/orgs` belongs to the backup set whenever `CORTEX_ORG_DBS=1`, and a
  backup is then N+1 databases plus the objects.** The control database's `.db`
  alone no longer describes everything on the volume: it holds identity, files,
  routing and quotas, and the documents themselves sit one file per organization.
  **Restoring only the control file resurrects identity with nothing behind it** —
  the console will list every file and every workspace, and each text file will
  open blank, which reads like data loss and is really a half restore. Deleting an
  organization unlinks its `org-<id>.db` and the `-wal`/`-shm` siblings, which is
  also why the two must be restored *together*: putting an older control `.db`
  back while keeping a newer `/data/orgs` (or the reverse) can leave a tenant
  database for an organization the control plane no longer knows about, or hide a
  document the control plane still names. Restore both from the same moment, or
  restore neither. The one artifact that still carries a whole instance in a
  single file is the console's ZIP export: it folds every organization's content
  inline, so it survives being restored onto an install with a different storage
  layout, and an import provisions the tenant databases the archive names.
- If you later buy a real domain, point an A record at the Elastic IP and just
  change `DOMAIN=`.

---

# Operations & recovery runbook (single-container)

The current image runs **one container** (app + Caddy + auto-HTTPS). No
docker-compose needed on the box. These examples assume you built or loaded
`nodarc:local` from this checkout. Volume: `nodarc-data`; SQLite uses `/data/authpad.db` plus its temporary WAL/SHM
companions while running; the app runs as **uid 1000**.

## Golden rules (read once, save yourself hours)

1. **x86_64 only.** The image is `linux/amd64`. Launching an ARM/Graviton box
   (`t4g.*`) fails with `no matching manifest for linux/arm64`. Use `t3.*`.
2. **After ANY DB edit from a root container, chown it back:**
   `sudo docker run --rm -v nodarc-data:/d alpine chown -R 1000:1000 /d`
   Root-owned `authpad.db` = app can read but not write → logins fail at session
   creation with `{"error":"server error"}`. This is the #1 gotcha.
3. **Restore order: seed the DB first, THEN start the app.** Starting first
   can initialize a different database. Keep the original backup separate.
4. **Keep the clock synced** (`sudo timedatectl set-ntp true`) — TOTP allows only
   ±30s drift; a skewed clock breaks every 2FA code.

## Fresh box, from zero

Install Docker, if it is not already installed:

```sh
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER   # log out/in
```

A fresh Docker host has no Nodarc image yet. Obtain one reviewed Linux/amd64
image locally before starting the container. Choose one of these paths:

- [Build from the reviewed source](README.md#run-it-self-hosted) on this host
  and record the resulting `IMAGE_TO_RUN` local image ID.
- On a small host, [load a reviewed image without a registry](#install-a-reviewed-image-on-a-small-host-without-a-registry)
  and record the verified `EXPECTED_IMAGE_ID`.
- Only when a public release is verified, follow the
  [published-image instructions](README.md#run-it-self-hosted) to pull its
  exact digest and record the resulting `IMAGE_TO_RUN` local image ID.

Complete only the image build, load or pull and image ID verification in the
linked instructions. Do not run their plain-HTTP first-start command before
this HTTPS first start.

This recipe is for a fresh installation only. Confirm that both the `nodarc`
container name and the `nodarc-data` volume name are unused. Docker reuses an
existing named volume. If either name exists, stop; do not remove or overwrite
it or use this recipe to initialize existing data. Follow the upgrade and
backup instructions for an existing installation.

Continue only after your selected image path succeeds. In a Docker-authorized
Bash shell, set `IMAGE_ID` to the recorded local image ID and configure the
first owner password as described in [Configure](README.md#configure). The
command checks that the exact image and platform are present before using them.

```bash
# Replace with the verified local image ID recorded above.
IMAGE_ID='sha256:REPLACE_WITH_VERIFIED_LOCAL_IMAGE_ID'
# DOMAIN's A record must point here; security group open on 80+443.
: "${ADMIN_PASSWORD:?export the first owner password before starting}" &&
  IMAGE_INFO=$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$IMAGE_ID") &&
  test "$IMAGE_INFO" = "$IMAGE_ID linux/amd64" &&
  docker run -d --name nodarc --pull=never -p 80:80 -p 443:443 \
    -e ADMIN_USERNAME -e ADMIN_PASSWORD -e DOMAIN=your-domain.example \
    -v nodarc-data:/data \
    --restart unless-stopped "$IMAGE_ID"
```

## Deploy / update (after CI is green on `main`)

Stage the new reviewed image **before** stopping the current instance. On
a small host use the reviewed image handoff above instead of building.

```sh
docker build --platform linux/amd64 -t nodarc:local . &&
  EXPECTED_IMAGE_ID=$(docker image inspect --format '{{.Id}}' nodarc:local) &&
  sh scripts/smoke-local-image.sh "$EXPECTED_IMAGE_ID"
```

Stop if any command fails; a previous image may still carry the local tag.
After the build/load and verification succeeded, record the exact new image ID,
confirm the actual container configuration and data volume, and take and verify
a stopped whole-volume backup. Keep the previous reviewed image for rollback.
For the standard single-container example, after those steps:

```sh
# Use the recorded, verified NEW image ID from the build/load step.
# If running in a new shell, set EXPECTED_IMAGE_ID to that exact recorded ID.
test -n "${EXPECTED_IMAGE_ID:-}" &&
test "$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$EXPECTED_IMAGE_ID")" = "$EXPECTED_IMAGE_ID linux/amd64" &&
  docker stop -t 12 nodarc &&
  docker rm nodarc &&
  docker run -d --name nodarc --pull=never -p 80:80 -p 443:443 \
    -e DOMAIN=your-domain.example \
    -v nodarc-data:/data --restart unless-stopped "$EXPECTED_IMAGE_ID"
```

Preserve all deployment-specific options and mounts; do not use the example
volume name if your deployment differs. Verify the restarted app over its
existing HTTPS address and sign in before considering older images for removal.
An image alone is not a database rollback; keep the matching pre-upgrade data
backup. Do not automatically prune the previous image or the data volume.

## Backup & restore (WAL-safe)

A private HTTP restore rehearsal using a published loopback port below requires
Docker Engine server 28 or newer with default bridge networking (see the
prerequisite at the top of this guide). Do not run these HTTP examples on an older
Engine.

**Never copy a running SQLite database or combine old control data with newer
objects or tenant databases.** Use the owner console's **Data → Export
everything** for a portable application archive. It contains sensitive user
content/password hashes and sealed 2FA data; protect it and keep the original
data key separately. An import replaces application data and signs everyone out.
Rehearse it only on a separate test installation first.

For a complete filesystem snapshot of the default `/data` layout, use the
following Bash/POSIX shell helper. Run it on the Docker host using a local
Unix-socket endpoint (including rootless Docker). It pins the selected endpoint
for all operations and rejects remote SSH/TCP contexts before touching volumes.
For a remote deployment, run the helper on that host rather than through a
remote Docker context. Confirm the actual named volume attached to this
instance; Compose normally prefixes volume names with its project name.
Before stopping, you can inspect only the `/data` mount name (rather than
printing the container environment):

```sh
# Single container; replace nodarc if it uses another name.
docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' nodarc
# HTTPS Compose stack; run in the existing project directory.
docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$(docker compose -f docker-compose.prod.yml ps -a -q nodarc-app)"
```

**Image-only or Compose install (no retagging):** stop the app container
yourself and keep every writer stopped until the backup finishes. In the
commands below, `nodarc` is your actual app container name or ID, not the
separate Compose proxy. For Compose, obtain the stopped app ID with
`docker compose -f docker-compose.prod.yml ps -a -q nodarc-app`.

The snapshot helper ships inside the image. Copy it from your **reviewed**
container into a private working directory; it runs on the Docker host (no
Docker socket is mounted into the app). For an older image without that file,
use `scripts/volume-snapshot.sh` from a reviewed checkout supporting this mode.

```sh
# Protect this directory: the helper does not encrypt the backup.
mkdir -p "$HOME/nodarc-backups" &&
  chmod 700 "$HOME/nodarc-backups" &&
  cd "$HOME/nodarc-backups" &&
  docker cp nodarc:/usr/local/share/nodarc/volume-snapshot.sh ./volume-snapshot.sh &&
  sh ./volume-snapshot.sh backup-container nodarc "$PWD"
```

The helper **never stops or starts containers**. It accepts an exited app with
exactly one volume mounted at `/data`, refuses bind mounts or any additional
mounts, and checks for other running containers using that volume before and
after archiving. `backup-container` also checks the container's configured
storage layout without printing environment values. It requires the image's
default `SQLITE_URI=sqlite:///data/authpad.db`, and the default blob and tenant
directories (unset or `/data/blobs` and `/data/orgs`, respectively; an
empty `BLOB_DIR` also uses the default). It deliberately refuses other
spellings, even paths under `/data` or an override for a disabled feature.
A valid-looking old database on the volume does not prove that the app uses it.
If refused, **do not change the production configuration to pass the check**:
identify the actual control DB, tenant DBs, objects, keys and any external
storage privately, stop all writers, capture them together and rehearse an
isolated restore. Explicit-volume mode cannot inspect an app's settings.
This check does not establish that the contents are complete or decryptable.

If a writer is observed, no final archive is reported. These
checks are not locks and cannot detect every transient writer: keep all writers
stopped yourself. The default layout also requires a nonempty control database
and an ordinary, syntactically valid `authpad.db.key` sidecar. This prevents
reporting a successful default snapshot when the data key is missing. It
cannot establish that the key matches the encrypted records. The helper accepts
the generated 64-digit hex key and canonical padded base64 for 32 bytes,
with optional surrounding ASCII whitespace, in a file of at most 4096 bytes.
Unusually formatted manually provisioned sidecars (for example, with Unicode
whitespace) may be rejected even if the app can parse them. Preserve the
original key material and resolve the configuration first; do not use external
mode to bypass a sidecar error. A custom storage or external key configuration
still requires the extra recovery steps below.
A separate Compose proxy’s configuration and certificates are not captured. Restart the
original app after the backup attempt, even if it failed. Retain the exact local
image; this command does not archive it or pull it.

The final archive path is printed only on success. For both backup modes, a
sibling `image-id` file records the exact **local Docker image ID** (not a
registry manifest digest) used to read it. The helper resolves any local tag
once, runs only the pinned image ID and never retags or pulls. Older backups
may lack the sidecar; use your trusted deployment record to select the matching
local image ID instead of guessing from a moving tag. To rehearse with that
image, set `ARCHIVE` to the printed
path. Confirm the ID against your own trusted deployment record first; no
network pull occurs and only a new volume can be used:

```sh
IMAGE_ID=$(cat "$(dirname "$ARCHIVE")/image-id") &&
RESTORE_VOLUME=$(sh ./volume-snapshot.sh restore-new "$ARCHIVE" "$IMAGE_ID") &&
docker run -d --name nodarc-restore-test --pull=never \
  -p 127.0.0.1:3031:3030 -v "$RESTORE_VOLUME:/data" "$IMAGE_ID"
```

**Explicit-volume alternative:** the original `backup EXISTING_VOLUME` mode
needs an existing local image tagged `nodarc:local`. The private
`docker run` and production Compose recipes use this tag by default, but the
default local/development Compose builds may auto-tag their service image
with the project name instead. Identify the reviewed local service image with
`docker compose images`, then tag its exact local image ID as `nodarc:local`,
or build the same reviewed checkout with `docker build -t nodarc:local .`.
Do not pull an unverified image or confuse the test image with a different
stored revision.

Stop the exact writer first (`docker stop nodarc` for the single container,
`docker compose -f docker-compose.prod.yml stop nodarc-app` for the HTTPS stack), and
make sure nothing else can write the volume until the snapshot finishes.

```sh
# Choose the actual volume name; do not use a guessed/empty replacement volume.
docker volume ls
mkdir -p "$HOME/nodarc-backups" && chmod 700 "$HOME/nodarc-backups"
# Replace the name for Compose or another existing deployment.
sh scripts/volume-snapshot.sh backup nodarc-data "$HOME/nodarc-backups"
```

The helper checks the existing volume, pins the exact local image ID from
`nodarc:local` before creating a container, refuses a running writer, mounts the data read-only, and archives the entire `/data` tree
(including SQLite sidecars, keys, blobs and org databases, if present). It checks
the compressed archive before publishing `data.tar.gz` in a private backup
subdirectory. A failure can leave an unpublished `.part` file even if its
gzip/tar structure is valid (for example, a writer restarted). The restore
helper refuses that suffix before touching Docker. Do not rename or alias
a partial archive to bypass the refusal; take a new stopped snapshot instead.
Restart the original stopped app after the backup attempt; do not remove its
volume.
Archive integrity checks are not a successful database restore rehearsal. Store
the result encrypted and separately from the source disk.

To rehearse, restore **only a trusted archive made by this helper** into a new
unused volume; the original is never mounted by restore:

```sh
# Set ARCHIVE to the exact finished data.tar.gz reported above.
# Run the matching reviewed image only after successful restore, on a private test port.
IMAGE_ID=$(cat "$(dirname "$ARCHIVE")/image-id") &&
RESTORE_VOLUME=$(sh scripts/volume-snapshot.sh restore-new "$ARCHIVE" "$IMAGE_ID") && \
  docker run -d --name nodarc-restore-test --pull=never \
  -p 127.0.0.1:3031:3030 -v "$RESTORE_VOLUME:/data" "$IMAGE_ID"
```

Only continue if restoration succeeded. Inspect the test instance at
`http://localhost:3031` using existing owner credentials; check organizations,
member access, documents, attachments, whiteboards, chat and 2FA. A failed
restore may leave its new volume for inspection; never substitute it into
production or delete the original during a rehearsal. The helper preserves the
archived ownership/modes; the normal app runs as uid 1000. This does not change
production routing or publish a service externally.

**Custom storage and key configuration:** capture the deployment settings and
all other data mounts from the same stopped state. `CORTEX_ORG_DBS`,
`CORTEX_ORG_DIR`, `BLOB_BACKEND`, `BLOB_DIR` and `SQLITE_URI` must match your
stored layout. If `CORTEX_DATA_KEY` was supplied externally instead of using
the default sidecar, explicitly prefix **each** backup and restore helper
invocation with `CORTEX_SNAPSHOT_KEY_SOURCE=external`. This is a non-secret
acknowledgment, not the data key. For example:

```sh
CORTEX_SNAPSHOT_KEY_SOURCE=external sh ./volume-snapshot.sh backup-container nodarc "$PWD"
CORTEX_SNAPSHOT_KEY_SOURCE=external sh ./volume-snapshot.sh restore-new "$ARCHIVE" "$IMAGE_ID"
```

Use this mode only for an installation actually configured with an external
key. In `backup-container` mode, the configuration check requires the operator's
key-source choice to match the container's `CORTEX_DATA_KEY` presence, without
printing its value. A valid old sidecar is not sufficient when an external key
is configured. This checks container environment metadata, not the key used by
arbitrary custom startup scripts. Explicit-volume backup and archive restore
cannot inspect the app's configuration; keep the actual original key-source
setting with your deployment record. Preserve the exact external secret securely
outside the archive and supply it through the existing protected configuration
when starting the test restore.
The helper does not read, accept or verify the secret, decrypt records, or check
database integrity; it cannot prove any key (even a well-formed sidecar) matches
the data. Never generate a replacement key to make a restore start. Missing
default-sidecar checks are a failure, not a reason to declare an external key.
For custom directories outside `/data`, this helper alone is not a full backup.
With the default inline layout, no optional directory is required; with
objects/per-organization storage, losing any corresponding data or key loses
access to content. The restore must use the same storage layout and matching
reviewed image before considering an upgrade.

This snapshot is separate from the server's daily housekeeping; retention,
checkpointing and compaction do not create a backup.

## Inspect / edit the DB directly

```sh
# read (no chown needed):
sudo docker run --rm -v nodarc-data:/d alpine sh -c \
  "apk add -q sqlite && sqlite3 -header -column /d/authpad.db 'SELECT id,email,name,role,totp_enabled FROM users;'"
```
For manual maintenance writes, always: `sudo docker run --rm -v nodarc-data:/d alpine chown -R 1000:1000 /d && sudo docker restart nodarc`

## 2FA lockout recovery

First check the authenticator's clock. A regular user's factor can be reset
by the owner in **Owner console → Accounts → shield**. Do not clear every
user's factor or edit sealed TOTP values with SQL.

For a locked-out owner, use the host-authorized **offline one-shot mode** in
images containing this feature. Exactly `OWNER_2FA_RESET=1` in the explicit
process environment (not an application `.env` file) clears the factors
and revokes every existing session **only for root/owner accounts** in one
transaction. It does not change passwords, initialize users, migrate the DB,
create data keys, decrypt secrets or start the app or Caddy. Empty, unset and
`0` are inert; other values are rejected. Earlier images can continue normal
startup on the flag and are not a substitute for this one-shot mode.

Use a reviewed image matching the database schema. Stop the original app and
all other writers, keep the stopped container intact, and take a protected
whole-volume backup before recovery. For the default single named `/data`
volume, including the app in a Compose stack, inspect the actual stopped
container rather than guessing the volume or image:

```sh
# APP is the existing stopped app container name or ID, not a proxy.
# Set it deliberately from your own deployment (Compose: ps -a -q nodarc-app).
APP=nodarc
# Confirm the stopped status and default storage configuration privately first.
# Emit only a verdict for the control DB's URI, never its value or other env.
DB_LAYOUT=$(docker inspect --format '{{- $db := false -}}{{- $ok := true -}}{{- range .Config.Env -}}{{- if eq (index (split . "=") 0) "SQLITE_URI" -}}{{- if eq . "SQLITE_URI=sqlite:///data/authpad.db" -}}{{- $db = true -}}{{- else -}}{{- $ok = false -}}{{- end -}}{{- end -}}{{- end -}}{{if and $db $ok}}default{{end}}' "$APP")
IMAGE_ID=$(docker inspect --format '{{.Image}}' "$APP")
DATA_VOLUME=$(docker inspect --format '{{if eq (len .Mounts) 1}}{{range .Mounts}}{{if and (eq .Type "volume") (eq .Destination "/data")}}{{.Name}}{{end}}{{end}}{{end}}' "$APP")
test "$(docker inspect --format '{{.State.Status}}' "$APP")" = exited &&
  test "$DB_LAYOUT" = default &&
  test -n "$IMAGE_ID" && test -n "$DATA_VOLUME" &&
  docker volume inspect "$DATA_VOLUME" >/dev/null &&
  docker image inspect "$IMAGE_ID" >/dev/null &&
  RUNNING=$(docker ps --filter "volume=$DATA_VOLUME" --format '{{.ID}}') &&
  test -z "$RUNNING" &&
  docker run --rm --pull=never --network none \
    -e OWNER_2FA_RESET=1 \
    --mount "type=volume,src=$DATA_VOLUME,dst=/data,volume-nocopy" "$IMAGE_ID"
```

Do not add any published ports or restart policy to this disposable recovery
container, and do not store the reset flag in normal Compose or service
configuration. For a custom SQLite URI or mounts, adapt the command to the
**actual existing control database** with its original mount/path and the
matching image; never initialize a replacement. Recovery refuses a missing,
in-memory, uninitialized, mismatched-schema, or ownerless database. It does not
need the data key because it does not decrypt the old factors, but preserve
and supply the original key and all original storage settings for normal
startup.

On successful exit, restart the original stopped app unchanged (for example
`docker start "$APP"` with its original configuration, and ensure the flag is
unset in that configuration). If the command fails, leave the original
volume and protected backup intact and investigate privately before trying
again. Sign in using your existing password, then immediately re-enroll MFA.
Other users' factors and sessions remain unaffected.

## Reset a password / create an owner

Passwords are bcrypt; you can only reset, not recover. `htpasswd` makes the hash.

```sh
# reset an existing user's password (change P and the email):
sudo docker run --rm -i -e P='new-pass' -v nodarc-data:/d alpine sh <<'EOF'
apk add -q sqlite apache2-utils
H=$(htpasswd -nbBC 12 x "$P" | cut -d: -f2)
sqlite3 /d/authpad.db "UPDATE users SET password_hash='$H' WHERE email='your-owner@example.com';"
EOF
sudo docker run --rm -v nodarc-data:/d alpine chown -R 1000:1000 /d && sudo docker restart nodarc

# create a new owner (role root); username must be lowercase (login lowercases it):
sudo docker run --rm -i -e U='owner2' -e P='new-pass' -v nodarc-data:/d alpine sh <<'EOF'
apk add -q sqlite apache2-utils
H=$(htpasswd -nbBC 12 x "$P" | cut -d: -f2)
sqlite3 /d/authpad.db "INSERT INTO users (email,password_hash,role,name) VALUES ('$U','$H','root','Owner');"
EOF
sudo docker run --rm -v nodarc-data:/d alpine chown -R 1000:1000 /d && sudo docker restart nodarc
```

## Login troubleshooting (message → cause → fix)

| What you see | Cause | Fix |
|---|---|---|
| "too many attempts; try again later" | brute-force throttle (in-memory) | `sudo docker restart nodarc` |
| "That username and password don't match" | wrong password / empty hash | reset password (above) |
| `{"error":"server error"}` after correct creds | DB not writable by app (root-owned file) | `chown -R 1000:1000` the volume, then restart |
| editor stuck "Loading…" / "Disconnected" | verify app/proxy availability and browser connection | inspect local app/Caddy logs; rebuild the reviewed source or use an independently verified image |

## Notes on this image

- `COOKIE_SECURE=1` is set automatically when `DOMAIN` is set (HTTPS).
- In embedded HTTPS mode, the entrypoint supervises the backend and Caddy.
  An unexpected exit of either stops the other and exits nonzero, allowing a
  configured Docker restart policy to act rather than leaving a broken proxy.
  Container TERM/INT is forwarded to both direct children; stopping is bounded
  (five seconds before forced termination and up to two more to observe exit).
  This is process supervision, not a readiness check or a guarantee of graceful
  editor persistence or certificate issuance. Without `DOMAIN` the backend is
  still executed directly. The separate production Compose stack is unchanged.
- In single-container HTTPS mode, Caddy's TLS data is under `/data/caddy`.
  The separate Compose Caddy service uses its own `nodarc-proxy-data` and
  `nodarc-proxy-config` volumes; preserve them when updating that stack.
- The app listens on IPv4 port 3030 by default. If you set `PORT` in a
  single-container HTTPS deployment (for example, `-e PORT=4107`), embedded
  Caddy uses `127.0.0.1:4107`. Use a fixed port from 1 to 65535, distinct
  from Caddy’s own listeners. You do not need to publish the backend port.
  An explicit `CORTEX_UPSTREAM` still takes precedence; the separate production
  Compose proxy continues to use `nodarc-app:3030`.

### Optional actual browser and backend release fixture

The manual **isolated-image-smoke** workflow also offers the unchecked
`browser_e2e` input. Selecting it builds/loads the reviewed main image once,
runs the original isolated Caddy/TERM smoke, then starts a **second disposable**
container from that local image for actual Chromium + Rust/SQLite checks. On a
standard hosted runner it installs a pinned Playwright tool in runner temporary
storage and uses a loopback-only TCP bridge to the fresh container's own
loopback (Docker `--network none`; no host Docker port publication, bind mounts,
existing data, registry login/push or real accounts). The browser performs actual
same-origin HTTP requests with the application's real encryption/session logic,
rather than mocked API responses. The fixture creates synthetic accounts with
generated temporary passwords, verifies signed-out login, explicit private-group
invite acceptance, human chat/reply/search/pin, membership withdrawal and compact
viewport. The test fails rather than substituting mocked responses if an
assertion, browser, local Docker endpoint or container loopback relay is unavailable.
It removes only the exact created container and generated anonymous volumes.

Passing establishes this bounded workflow on that reviewed image only. It does
not test real users, public connectivity, TLS, real direct peer file transfer,
full editor/board migration or whole-app accessibility. The separate direct-peer
diagnostic remains a separate manual workflow. No production deployment is made.
