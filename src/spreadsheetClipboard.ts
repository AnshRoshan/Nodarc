// Spreadsheet clipboard uses tab-separated fields with CSV-style quoting.
// Quote empty values too, so a final one-cell empty row round-trips even
// when external applications end a clipboard payload with a record separator.
export function clipboardField(value: string): string {
  return value === "" || /[\t\r\n"]/.test(value)
    ? '"' + value.replace(/"/g, '""') + '"' : value;
}

export function parseGridPaste(text: string): string[][] {
  if (!text.length) return [];
  if (text.length > 2 * 1024 * 1024) throw new Error("Clipboard text is too large. Paste a smaller range.");
  const rows: string[][] = [];
  let row: string[] = [], count = 0, width = 0, i = 0;
  while (true) {
    let value = "";
    if (text[i] === '"') {
      i++;
      for (;;) {
        const next = text.indexOf('"', i);
        if (next === -1) throw new Error("Paste contains an unclosed quoted cell.");
        value += text.slice(i, next);
        i = next + 1;
        if (text[i] !== '"') break;
        value += '"';
        i++;
      }
      if (i < text.length && !/[\t\r\n]/.test(text[i]))
        throw new Error("Paste contains unexpected text after a quoted cell.");
    } else {
      const start = i;
      while (i < text.length && text[i] !== "\t" && text[i] !== "\r" && text[i] !== "\n") i++;
      value = text.slice(start, i);
    }
    if (++count > 50_000) throw new Error("Paste at most 50,000 cells at a time.");
    row.push(value);
    if (text[i] === "\t") { i++; continue; }
    width = Math.max(width, row.length);
    // The grid selects the bounding rectangle, including holes in uneven rows.
    if ((rows.length + 1) * width > 50_000) throw new Error("Paste at most a 50,000-cell range at a time.");
    rows.push(row);
    if (i >= text.length) break;
    if (text[i++] === "\r" && text[i] === "\n") i++;
    if (i === text.length) break;
    row = [];
  }
  return rows;
}
