// Local export intentionally covers the loaded preview, not the whole workbook.
// Keep the same cell budget as the workbook worker even after structural edits.
const MAX_ROWS = 5_000;
const MAX_COLUMNS = 200;
const MAX_CELLS = 50_000;
const MAX_CSV_CHARS = 16 * 1024 * 1024;

type PreviewSheet = {
  data: (string | number | boolean | null)[][];
  startRow: number;
  startColumn: number;
  totalRows: number;
  totalColumns: number;
  truncated: boolean;
};
type Edits = Record<string, string>;

export function columnName(index: number) {
  let name = "";
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) {
    name = String.fromCharCode(65 + ((value - 1) % 26)) + name;
  }
  return name;
}

export function previewCsvRange(sheet: PreviewSheet, edits: Edits) {
  // Rows/columns outside the loaded preview are not known empty cells.
  // Deleting a row/column from a truncated preview cannot make the next
  // unseen row/column available. Restrict to the known rectangle.
  const availableRows = Math.min(sheet.data.length, MAX_ROWS);
  let columns = availableRows > 0 ? MAX_COLUMNS : 0;
  for (let i = 0; i < availableRows; i++) {
    columns = Math.min(columns, sheet.data[i].length);
  }
  const rows = columns ? Math.min(availableRows, Math.floor(MAX_CELLS / columns)) : 0;
  let omittedEdits = 0;
  for (const key in edits) {
    const [r, c] = key.split(":").map(Number);
    if (!(r >= sheet.startRow && r < sheet.startRow + rows &&
          c >= sheet.startColumn && c < sheet.startColumn + columns)) omittedEdits++;
  }
  const range = rows && columns
    ? `${columnName(sheet.startColumn)}${sheet.startRow + 1}:${columnName(sheet.startColumn + columns - 1)}${sheet.startRow + rows}`
    : "";
  return {
    rows, columns, range, omittedEdits,
    partial: sheet.truncated || rows < sheet.totalRows || columns < sheet.totalColumns || omittedEdits > 0,
  };
}

function tooLarge(): never {
  throw new Error("CSV preview exceeds the export size limit. Download the shared file instead.");
}

function escapeCsv(value: string, remaining: number) {
  if (value.length > remaining) tooLarge();
  if (!/[",\r\n]/.test(value)) return value;
  let length = value.length + 2;
  // Account for escaped quotes before allocating the encoded value.
  for (let i = value.indexOf('"'); i !== -1; i = value.indexOf('"', i + 1)) {
    if (++length > remaining) tooLarge();
  }
  if (length > remaining) tooLarge();
  return `"${value.replace(/"/g, '""')}"`;
}

export function serializePreviewCsv(sheet: PreviewSheet, edits: Edits) {
  const plan = previewCsvRange(sheet, edits);
  if (!plan.range) throw new Error("No loaded cells to export.");
  let chars = 1; // BOM
  const lines: string[] = [];
  for (let r = 0; r < plan.rows; r++) {
    const cells: string[] = [];
    for (let c = 0; c < plan.columns; c++) {
      const key = `${sheet.startRow + r}:${sheet.startColumn + c}`;
      const cell = sheet.data[r][c];
      const value = edits[key] ?? (cell == null ? "" : String(cell));
      const separator = c ? 1 : 0;
      const encoded = escapeCsv(value, MAX_CSV_CHARS - chars - separator);
      chars += encoded.length + separator;
      cells.push(encoded);
    }
    chars += r ? 2 : 0;
    if (chars > MAX_CSV_CHARS) tooLarge();
    lines.push(cells.join(","));
  }
  return { ...plan, csv: "\uFEFF" + lines.join("\r\n") };
}
