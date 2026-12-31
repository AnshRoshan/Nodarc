# Nodarc public showcase and interactive demo (source only)

This repository folder contains the source for an independent, static introduction to the self-hosted app. The [published showcase](https://anshroshan.github.io/Nodarc/) and [fictional interactive demo](https://anshroshan.github.io/Nodarc/demo.html) are available on GitHub Pages; neither is an authenticated Nodarc instance.
It contains no sign-up form, login, user accounts, API calls, analytics, remote
fonts or runtime dependencies. The small illustrations of editing, chat and
files use fictional content. The landing requests no JavaScript or 3D assets.

To prepare and preview the site from a checkout, use a new temporary or
otherwise empty output **path that does not yet exist, outside the checkout**:

```sh
node docs/site/build.mjs /tmp/nodarc-showcase-preview
python3 -m http.server --bind 127.0.0.1 --directory /tmp/nodarc-showcase-preview 4173
```

Open `http://127.0.0.1:4173`. The output is relocatable beneath a URL path. The build stages only allowlisted page files, local brand
icons, the project license and text copies of the public install, security and
contribution guides. It does not install packages, start the authenticated app,
connect to a backend or publish an image.

The landing page links to `demo.html`, a separate fictional Field Studio
workspace that demonstrates local group conversations, direct messages,
literal search, same-conversation replies, group pins, a sample Markdown
file and a simplified whiteboard. It uses only in-memory JavaScript state
and plain-text rendering; the demo's content security policy prohibits
network connections. It does not share data with the authenticated app,
create real accounts, emulate remote peers or represent live collaborative
synchronization. Reload or select Reset demo to restore the fixtures.
Use fictional/sample content only. No analytics or browser storage.

## Optional GitHub Pages publishing

The Pages workflow builds and checks only the static showcase on relevant
pull requests with read-only permissions. It uploads and deploys the artifact
only when the workflow is manually run in the canonical release repository from
`main` with `publish` explicitly selected. The default manual run is verification-only. A repository maintainer
must separately select GitHub Actions as the Pages source in repository
settings. Use the verified deployment URL from the workflow environment; this
is not an authenticated Nodarc instance or login/demo service.

For the app itself see the [installation guide](../../README.md#run-it-self-hosted).
