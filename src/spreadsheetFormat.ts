// A filename is a hint, not a mandate to convert bytes in place. Prefer a
// recognized suffix, then a recognized MIME for extensionless/renamed files.
export type WorkbookFormat = "xls" | "xlsx" | "csv";
export type WorkbookSource = WorkbookFormat | "unsupported";
export function intendedWorkbookFormat(
  name: string,
  mime: string,
): WorkbookFormat | null {
  const suffix = /\.([^.\/]+)$/.exec(name)?.[1].toLowerCase();
  if (suffix === "xls" || suffix === "xlsx" || suffix === "csv") return suffix;
  switch (mime.split(";", 1)[0].trim().toLowerCase()) {
    case "application/vnd.ms-excel":
      return "xls";
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
      return "xlsx";
    case "text/csv":
      return "csv";
    default:
      return null;
  }
}

// There is no CSV magic signature. Only treat ordinary UTF-8 text as a CSV
// candidate; the caller must separately have a CSV filename/MIME. Reject
// known XML/HTML spreadsheet containers and binary/control-bearing streams.
// Decode in small chunks so this check does not hold another full-file string.
function plainUtf8Text(buf: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buf);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let prefix = "";
  try {
    for (let i = 0; i < bytes.length; i += 8192) {
      const text = decoder.decode(bytes.subarray(i, i + 8192), {
        stream: true,
      });
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) return false;
      if (prefix.length < 256) {
        const part = prefix.length ? text : text.trimStart();
        prefix += part.slice(0, 256 - prefix.length);
      }
    }
    decoder.decode(); // an incomplete final UTF-8 sequence is not a CSV candidate
  } catch {
    return false;
  }
  // CSV has no reliable signature. Prefer a read-only preview for markup,
  // SYLK or DIF rather than destructively exporting another text format.
  return !/^(?:<|ID;P|TABLE\r?\n0,1\r?\n)/i.test(prefix);
}

export function sourceWorkbookFormat(
  buf: ArrayBuffer,
  container: "legacy" | "zip" | "other",
  parsedBookType?: string,
): WorkbookSource {
  if (container === "legacy") {
    // The XLS writer emits a compound workbook. Do not convert raw BIFF
    // streams or other non-compound legacy encodings just because they parse.
    return new Uint8Array(buf, 0, Math.min(1, buf.byteLength))[0] === 0xd0
      ? "xls"
      : "unsupported";
  }
  if (container === "zip")
    return parsedBookType === "xlsx" ? "xlsx" : "unsupported";
  return (!parsedBookType || parsedBookType === "csv") && plainUtf8Text(buf)
    ? "csv"
    : "unsupported";
}
