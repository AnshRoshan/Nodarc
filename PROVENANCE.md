# Source provenance

Nodarc builds on [Rustpad](https://github.com/ekzhang/rustpad) and
[Cortex](https://github.com/AnshRoshan/cortex). The rebrand started from
[Cortex commit f834588dc743fe665d02f6d2aa902abc831bb185](https://github.com/AnshRoshan/cortex/commit/f834588dc743fe665d02f6d2aa902abc831bb185)
(tree a47695a5bc39742a49f66e6e2f77bc8d3d122bba). The [MIT license and original
copyright notice](LICENSE) are retained. The [legacy illustration source and
third-party notices](scripts/cortex-hero/README.md) remain in the source archive;
the Nodarc app and static showcase do not ship that legacy scene. The bundled
SheetJS Community Edition spreadsheet dependency is Apache-2.0; its exact
[upstream license](public/licenses/sheetjs-0.20.3-LICENSE.txt) and
[attribution](public/licenses/sheetjs-0.20.3-attribution.txt) ship in the app's
public assets. Nodarc's MIT license does not replace third-party licenses.

Some technical identifiers retain their original spelling, including
CORTEX_* environment variables, request headers, storage names within a data
volume, migrations and the Rustpad crate names. This is intentional; it does
not imply that moving an existing deployment to a new container or data volume
is automatic. Keep a backup and verify any restore separately. Existing TOTP
enrollments retain their saved labels and codes; newly enrolled authenticators
show Nodarc. Export filenames use Nodarc, while the archive manifest format
and its existing identifiers are unchanged.

### Default whiteboard font

The self-hosted app serves the seven unmodified Excalifont WOFF2 subsets
(64,768 bytes) from the locked `@excalidraw/excalidraw` 0.18.1 distribution.
The [upstream face descriptor and license](https://github.com/excalidraw/excalidraw/blob/v0.18.1/packages/excalidraw/fonts/Excalifont/index.ts)
identifies each file. Excalifont is copyright 2024 Excalidraw, distributed under
SIL OFL 1.1, not this repository's MIT license. Its copyright, trademark and
license text ship at `/licenses/excalifont-0.18.1-OFL.txt`.
The build verifies each subset's SHA-256. The board loads subsets on demand;
they are not part of the service worker's install-time cache. Other drawing
faces or glyphs may use local fallback lettering. The app's default CSP still
blocks external fonts.
