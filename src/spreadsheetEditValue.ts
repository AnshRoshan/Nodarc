// A whole-number string with leading padding is often an identifier (for
// example a stock code). Do not silently discard those characters on save.
export function workbookEditValue(value: string): string | number | boolean {
  const t = value.trim();
  if (/^-?0\d+$/.test(t)) return value;
  // Preserve the existing inference for ordinary numbers, booleans and text.
  if (/^-?\d+(\.\d+)?$/.test(t) && t.length < 16) return Number(t);
  if (/^(true|false)$/i.test(t)) return t.toLowerCase() === "true";
  return value;
}
