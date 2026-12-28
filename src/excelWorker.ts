// Spreadsheet parsing stays off the main thread and is deliberately bounded:
// compressed workbooks can expand far beyond their upload size.
import * as XLSX from "xlsx";
import { sourceWorkbookFormat } from "./spreadsheetFormat.ts";

type SheetRow = (string | number | boolean | null)[];

const MAX_SHEETS = 25;
const MAX_COLUMNS = 200;
const MAX_CELLS_PER_SHEET = 50_000;
const MAX_ROWS_PER_SHEET = 5_000;
const PARSED_ROW_LIMIT = MAX_ROWS_PER_SHEET + 1;
const MAX_EXPANDED_BYTES = 128 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 10_000;

// One edited cell, addressed in absolute 0-based sheet coordinates.
type CellEdit = { row: number; col: number; value: string | number | boolean };

// Structural change to a sheet. Applied to the FULL workbook at save time
// (before cell edits), so rows/columns beyond the on-screen preview shift
// correctly too. Index is an absolute 0-based row/column.
export type SheetOp =
  | { type: "insertRow"; index: number }
  | { type: "deleteRow"; index: number }
  | { type: "insertCol"; index: number }
  | { type: "deleteCol"; index: number };

type ParseRequest = { id: number; cmd?: "parse"; buf: ArrayBuffer };
type SaveRequest = {
  id: number;
  cmd: "save";
  buf: ArrayBuffer;
  edits: Record<string, CellEdit[]>; // sheet name -> edits
  ops: Record<string, SheetOp[]>; // sheet name -> structural changes
  bookType: "xlsx" | "xls" | "csv";
};

function checkZipExpansion(buffer: ArrayBuffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 4 || view.getUint32(0, true) !== 0x04034b50) return;
  let expanded = 0;
  let entries = 0;
  for (let offset = 0; offset + 46 <= view.byteLength; offset += 1) {
    if (view.getUint32(offset, true) !== 0x02014b50) continue;
    expanded += view.getUint32(offset + 24, true);
    entries += 1;
    if (expanded > MAX_EXPANDED_BYTES || entries > MAX_ZIP_ENTRIES) {
      throw new Error("Workbook is too large to preview safely");
    }
  }
}

const ctx = self as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

// Preserve merge geometry alongside cells. A range denotes actual physical
// rows/columns, not indexes in the bounded preview.
function shiftMerge(
  input: XLSX.Range,
  op: SheetOp,
  bookType: SaveRequest["bookType"],
): XLSX.Range | null {
  const axis = op.type.endsWith("Row") ? "r" : "c";
  const start = input.s[axis];
  const end = input.e[axis];
  const range = { s: { ...input.s }, e: { ...input.e } };
  if (op.type.startsWith("insert")) {
    if (op.index <= start) range.s[axis]++;
    if (op.index <= end) range.e[axis]++;
  } else {
    if (op.index === start) {
      if (start === end) return null; // whole merge removed
      // This deletes the merge's value-bearing anchor but leaves part of
      // its footprint. Do not pick another cell or silently lose the value.
      throw new Error(
        "Cannot delete the leading row or column of a surviving merged cell. Unmerge it in a spreadsheet editor first.",
      );
    }
    if (op.index < start) range.s[axis]--;
    if (op.index <= end) range.e[axis]--;
  }
  if (range.s.r === range.e.r && range.s.c === range.e.c) return null;
  const limit = bookType === "xls"
    ? { r: 65_536, c: 256 }
    : { r: 1_048_576, c: 16_384 };
  if (range.e.r >= limit.r || range.e.c >= limit.c) {
    throw new Error(
      "This change would move a merged cell outside the workbook's supported rows or columns.",
    );
  }
  return range;
}

// Shift a worksheet's cells by one structural row/column insertion or
// deletion, returning a fresh worksheet (SheetJS has no native support).
function shiftWorksheet(
  ws: XLSX.WorkSheet,
  op: SheetOp,
  bookType: SaveRequest["bookType"],
): XLSX.WorkSheet {
  const isRow = op.type === "insertRow" || op.type === "deleteRow";
  const isInsert = op.type === "insertRow" || op.type === "insertCol";
  const range = ws["!ref"]
    ? XLSX.utils.decode_range(ws["!ref"])
    : { s: { r: 0, c: 0 }, e: { r: 0, c: 0 } };
  const out: XLSX.WorkSheet = {};
  const merges: XLSX.Range[] = [];
  for (const old of ws["!merges"] ?? []) {
    const moved = shiftMerge(old, op, bookType);
    if (moved) merges.push(moved);
  }
  if (merges.length) out["!merges"] = merges;
  for (const [addr, cell] of Object.entries(ws)) {
    if (addr.charAt(0) === "!") continue;
    const pos = XLSX.utils.decode_cell(addr);
    let r = pos.r;
    let c = pos.c;
    if (isRow) {
      if (isInsert) {
        if (r >= op.index) r += 1;
      } else {
        if (r === op.index) continue;
        if (r > op.index) r -= 1;
      }
    } else {
      if (isInsert) {
        if (c >= op.index) c += 1;
      } else {
        if (c === op.index) continue;
        if (c > op.index) c -= 1;
      }
    }
    out[XLSX.utils.encode_cell({ r, c })] = cell;
  }
  const axis = isRow ? "r" : "c";
  const used = { s: { ...range.s }, e: { ...range.e } };
  if (isInsert) {
    used.e[axis]++;
  } else if (op.index <= used.e[axis]) {
    // In an offset worksheet, the new anchor can otherwise end up outside
    // !ref and disappear during serialization even as its merge moves.
    if (op.index < used.s[axis]) used.s[axis]--;
    used.e[axis] = Math.max(used.s[axis], used.e[axis] - 1);
  }
  out["!ref"] = XLSX.utils.encode_range(used);
  return out;
}

// SheetJS can expose the opaque VBA part without running it. Its public
// types omit the "macro" tag it emits for legacy Excel macro sheets.
function hasWorkbookMacros(book: XLSX.WorkBook): boolean {
  return book.vbaraw != null || book.SheetNames.some(
    (name) => (book.Sheets[name]?.["!type"] as unknown) === "macro",
  );
}

// A renamed native workbook can still be opened by MIME. Do not rely on its
// filename to distinguish BIFF/OLE or a zipped workbook from plain CSV.
function workbookContainer(buf: ArrayBuffer): "legacy" | "zip" | "other" {
  const b = new Uint8Array(buf, 0, Math.min(buf.byteLength, 8));
  const compound = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  if (compound.every((v, i) => b[i] === v)) return "legacy";
  if (b.length >= 4 && b[0] === 0x09 && [0x00, 0x02, 0x04, 0x08].includes(b[1])) return "legacy";
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return "zip";
  return "other";
}

// Inspect stored worksheet cells, including other and hidden sheets. The
// parse result is only a hint: on Save we check the fully parsed source.
function hasStoredFormulas(book: XLSX.WorkBook): boolean {
  for (const name of book.SheetNames) {
    const sheet = book.Sheets[name];
    if (!sheet) continue;
    for (const key in sheet) {
      if (key.startsWith("!") || !Object.prototype.hasOwnProperty.call(sheet, key)) continue;
      const cell = sheet[key];
      if (typeof cell?.f === "string" || typeof cell?.F === "string") return true;
    }
  }
  return false;
}

// Both open and save return the same bounded display representation. Saving
// already has the edited in-memory workbook; don't parse the serialized bytes
// a second time or send a full workbook to the main thread.
function previewWorkbook(workbook: XLSX.WorkBook, parsedRowLimit = Infinity) {
  const sheets = workbook.SheetNames.slice(0, MAX_SHEETS).map((name) => {
    const worksheet = workbook.Sheets[name];
    const ref = worksheet["!fullref"] || worksheet["!ref"];
    const original = ref ? XLSX.utils.decode_range(ref) : null;
    const totalRows = original ? original.e.r - original.s.r + 1 : 0;
    const totalColumns = original ? original.e.c - original.s.c + 1 : 0;
    const columns = Math.max(1, Math.min(totalColumns, MAX_COLUMNS));
    const rows = Math.max(
      0,
      Math.min(
        totalRows,
        MAX_ROWS_PER_SHEET,
        // SheetJS sheetRows is an absolute row limit, not relative to the
        // used range. An offset sheet may have fewer (or zero) loaded rows.
        // Do not represent cells removed by parsing as known empty values.
        parsedRowLimit - (original?.s.r ?? 0),
        Math.floor(MAX_CELLS_PER_SHEET / columns),
      ),
    );
    const range =
      original && rows > 0
        ? {
            s: original.s,
            e: {
              r: original.s.r + Math.max(0, rows - 1),
              c: original.s.c + Math.max(0, columns - 1),
            },
          }
        : undefined;
    const data = range
      ? XLSX.utils.sheet_to_json<SheetRow>(worksheet, {
          header: 1,
          defval: null,
          raw: false,
          dateNF: "yyyy-mm-dd",
          range,
        })
      : [];
    return {
      name,
      data,
      totalRows,
      totalColumns,
      startRow: original?.s.r ?? 0,
      startColumn: original?.s.c ?? 0,
      truncated: rows < totalRows || columns < totalColumns,
    };
  });
  return {
    sheets,
    omittedSheets: Math.max(0, workbook.SheetNames.length - MAX_SHEETS),
    hasFormulas: hasStoredFormulas(workbook),
  };
}

// Parse a workbook fully (no row cap) and apply edited cells, keeping the
// original typed values for everything the user didn't touch.
function saveWorkbook(req: SaveRequest) {
  checkZipExpansion(req.buf);
  const workbook = XLSX.read(new Uint8Array(req.buf), {
    type: "array",
    cellDates: true,
    // Retain date and numeric display formats on untouched/moved cells.
    cellNF: true,
    cellStyles: false,
    bookVBA: true,
  });
  // Guard the serializer too: an incorrectly named XLSX/XLS, or a stale
  // caller, must never turn a macro workbook into a macro-free replacement.
  if (hasWorkbookMacros(workbook)) {
    throw new Error("Macro-enabled workbooks are read-only here.");
  }
  const structural = Object.values(req.ops ?? {}).some(ops => ops.length > 0);
  const container = workbookContainer(req.buf);
  const legacy = container === "legacy" || req.bookType === "xls";
  const toCsv = container === "zip" && req.bookType === "csv";
  if ((legacy || toCsv || (req.bookType !== "csv" && structural)) && hasStoredFormulas(workbook)) {
    if (legacy) {
      throw new Error("Formula-bearing legacy XLS workbooks are read-only here. The XLS writer would replace formulas with cached values. Download the original to edit in a spreadsheet app.");
    }
    if (toCsv) {
      throw new Error("Saving this workbook as CSV would discard its formulas. Download the original to edit in a spreadsheet app.");
    }
    throw new Error("Row and column changes cannot be saved in a workbook with formulas because references may become stale. No changes were sent.");
  }
  if (sourceWorkbookFormat(req.buf, container, workbook.bookType) !== req.bookType) {
    throw new Error("Cannot preserve this file's source format. No changes were sent. Download the original to edit it in a spreadsheet app.");
  }
  for (const [sheetName, ops] of Object.entries(req.ops ?? {})) {
    for (const op of ops) {
      const worksheet = workbook.Sheets[sheetName];
      if (!worksheet) continue;
      workbook.Sheets[sheetName] = shiftWorksheet(worksheet, op, req.bookType);
    }
  }
  for (const [sheetName, edits] of Object.entries(req.edits)) {
    if (!edits.length) continue;
    let worksheet = workbook.Sheets[sheetName];
    if (!worksheet) {
      worksheet = XLSX.utils.aoa_to_sheet([]);
      XLSX.utils.book_append_sheet(workbook, worksheet, sheetName);
    }
    const range = worksheet["!ref"]
      ? XLSX.utils.decode_range(worksheet["!ref"])
      : { s: { r: 0, c: 0 }, e: { r: 0, c: 0 } };
    for (const edit of edits) {
      const addr = XLSX.utils.encode_cell({ r: edit.row, c: edit.col });
      const cell: XLSX.CellObject =
        typeof edit.value === "number"
          ? { t: "n", v: edit.value }
          : typeof edit.value === "boolean"
            ? { t: "b", v: edit.value }
            : edit.value === ""
              ? { t: "z" }
              : { t: "s", v: edit.value };
      if (cell.t === "z") delete worksheet[addr];
      else worksheet[addr] = cell;
      range.s.r = Math.min(range.s.r, edit.row);
      range.s.c = Math.min(range.s.c, edit.col);
      range.e.r = Math.max(range.e.r, edit.row);
      range.e.c = Math.max(range.e.c, edit.col);
    }
    worksheet["!ref"] = XLSX.utils.encode_range(range);
  }
  const out = XLSX.write(workbook, {
    type: "array",
    bookType: req.bookType,
  }) as ArrayBuffer;
  ctx.postMessage(
    { id: req.id, ok: true, buf: out, ...previewWorkbook(workbook) },
    [out],
  );
}

self.addEventListener("message", (event: MessageEvent) => {
  const req = event.data as ParseRequest | SaveRequest;
  try {
    if (req.cmd === "save") {
      saveWorkbook(req);
      return;
    }
    const buf = req.buf;
    checkZipExpansion(buf);
    const workbook = XLSX.read(buf, {
      type: "array",
      cellDates: true,
      cellHTML: false,
      cellNF: false,
      cellStyles: false,
      bookVBA: true,
      sheetRows: PARSED_ROW_LIMIT,
    });
    const container = workbookContainer(buf);
    ctx.postMessage({
      id: req.id, ok: true, hasMacros: hasWorkbookMacros(workbook), container,
      sourceFormat: sourceWorkbookFormat(buf, container, workbook.bookType),
      ...previewWorkbook(workbook, PARSED_ROW_LIMIT),
    });
  } catch (error) {
    ctx.postMessage({
      id: req.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
