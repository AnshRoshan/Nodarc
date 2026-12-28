type Cell = string | number | boolean | null;

// Return preview-relative indices in workbook order. A pending edit replaces
// the old value, even when the user cleared the cell. Only copy touched rows.
export function matchingPreviewRows(
  data: Cell[][], startRow: number, startColumn: number, columns: number,
  edits: Record<string, string>, search: string,
): number[] {
  const query = search.trim().toLowerCase();
  if (!query) return data.map((_, i) => i);

  const changed = new Map<number, Cell[]>();
  for (const [key, value] of Object.entries(edits)) {
    const [r, c] = key.split(":").map(Number);
    const i = r - startRow, k = c - startColumn;
    if (!(i >= 0 && i < data.length && k >= 0 && k < columns)) continue;
    let row = changed.get(i);
    if (!row) {
      row = data[i].slice(0, columns);
      changed.set(i, row);
    }
    row[k] = value;
  }

  const matches: number[] = [];
  for (let i = 0; i < data.length; i++) {
    const row = changed.get(i) ?? data[i];
    if (row.some((v, k) => k < columns && v != null && String(v).toLowerCase().includes(query)))
      matches.push(i);
  }
  return matches;
}
