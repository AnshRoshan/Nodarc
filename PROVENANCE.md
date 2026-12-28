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
