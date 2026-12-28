# Workspace file downloads

Raw file previews, file downloads, workspace exports and selected-file ZIPs
resolve the actual live session and current file/workspace group permissions
before reading protected bytes. Membership changes, moves and restore share the
same access gate used to admit the bytes. Selected ZIPs are all-or-nothing and
must contain unique files from the same visible workspace.

Downloads keep the existing live text snapshots, binary revisions, filename
handling, empty-folder markers, and archive limit of 5,000 files and 256 MiB of
uncompressed content. Archive compression runs on detached, already-admitted
entries without holding the access gate or rereading stored content. Two
concurrent archive snapshots/compression jobs are admitted; busy requests can be
retried. The audit event records snapshot admission, not network delivery.

Successful content responses use `Cache-Control: no-store`. An access revocation
prevents new materialization; it cannot retract bytes from a request already
admitted before the change or erase previously saved/client-cached copies. Existing raster/media/PDF preview type rules are retained; SVG media-type
essence variants and malformed headers use the byte-stream fallback. File
downloads remain attachments. The
session is checked again before admitting the snapshot, including a sign-out or
expiry that occurred during materialization. No authorization lock is held while
sending response bytes to a browser.

The spreadsheet toolbar's **Export preview CSV** is a local, values-only
download of the named absolute cell range. It includes local cell edits already
in the grid and row/column shifts within that range, not unseen worksheet rows,
other sheets, formatting or workbook formulas. Search and pagination do not
limit the export. The range, partial-sheet status, and any local edits outside
the range are shown before download; the filename identifies the range.
CSV importers may reinterpret text as numbers, dates or formulas.

The export uses at most 5,000 loaded rows, 200 columns, 50,000 cells and
16 Mi UTF-16 code units of CSV text; oversized output is refused rather than
silently cut. An empty or unparsed range has no preview download. The separate
shared-file download reads the complete currently saved file from the server,
not unsaved local changes. CSV export changes neither the saved file nor the
local editing state.

When there are unsaved workbook edits, **Download edited workbook** prepares
a separate local copy of all sheets using the same guarded XLS, XLSX or CSV
writer as Save. It includes pending cell edits and supported row/column
operations, including preserved data beyond the preview. It does not reread
or update the shared file, commit a revision, or clear local edits. A filename
ending in `-unsaved-copy` identifies the separate file; the original format
family and existing read-only restrictions still apply. It is a reserialized
workbook, not an exact copy of every original formatting or Excel-specific
feature. The existing conflict recovery action still exports the particular
attempted save batch. Preparing an edited copy is cancelled when the file
visit ends.
