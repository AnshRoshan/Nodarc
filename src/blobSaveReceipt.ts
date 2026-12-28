// Both board and workbook PUTs use the same compare-and-swap endpoint. A
// successful update advances the exact requested revision by one. A 2xx
// without that receipt is uncertain: it must not commit the client's edits.
export async function acknowledgedBlobRevision(res: Response, expected: number): Promise<number> {
  const result: unknown = await res.json().catch(() => null);
  if (typeof result === "object" && result !== null &&
      "ok" in result && result.ok === true && "revision" in result &&
      typeof result.revision === "number" && Number.isSafeInteger(result.revision) &&
      Number.isSafeInteger(expected) && expected >= 0 && result.revision === expected + 1) {
    return result.revision;
  }
  throw new Error("Could not confirm that the file was saved.");
}
