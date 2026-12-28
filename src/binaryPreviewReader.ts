// Same source-file size budget as the normal upload/ZIP import paths.
// This bounds received preview bytes, not a parser's decompression or CPU.
export const BINARY_PREVIEW_BYTES = 32 * 1024 * 1024;
export type BinaryPreviewKind = "pdf" | "word";
export type BinaryPreviewProblem = "unavailable" | "too-large" | "format" | "failed";

export class BinaryPreviewError extends Error {
  readonly problem: BinaryPreviewProblem;
  constructor(problem: BinaryPreviewProblem) {
    super(problem);
    this.problem = problem;
    Object.setPrototypeOf(this, BinaryPreviewError.prototype);
  }
}

function mimeAllowed(response: Response, kind: BinaryPreviewKind) {
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  return mime === "application/octet-stream" ||
    (kind === "pdf" ? mime === "application/pdf" :
      mime === "application/zip" ||
      mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
}

function hasSignature(bytes: Uint8Array, kind: BinaryPreviewKind) {
  if (kind === "word") {
    // Normal DOCX packages begin with a ZIP local-file header. The actual
    // Open XML package contents still need validation by the parser.
    return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4;
  }
  // Recognize the PDF header near the start, without interpreting its body.
  for (let i = 0; i < 1024 && i + 4 < bytes.length; i++) {
    if (bytes[i] === 0x25 && bytes[i+1] === 0x50 && bytes[i+2] === 0x44 &&
        bytes[i+3] === 0x46 && bytes[i+4] === 0x2d) return true;
  }
  return false;
}

export async function readBinaryPreview(
  response: Response,
  kind: BinaryPreviewKind,
  signal: AbortSignal,
  limit = BINARY_PREVIEW_BYTES,
): Promise<ArrayBuffer> {
  const cancelBody = () => { void response.body?.cancel().catch(() => {}); };
  const aborted = () => new DOMException("Aborted", "AbortError");
  if (signal.aborted) {
    cancelBody();
    throw aborted();
  }
  if (!response.ok) {
    cancelBody();
    throw new BinaryPreviewError([401, 403, 404].includes(response.status) ? "unavailable" : "failed");
  }
  if (!response.body || !mimeAllowed(response, kind)) {
    cancelBody();
    throw new BinaryPreviewError("format");
  }
  const declared = response.headers.get("content-length");
  if (declared && /^\d+$/.test(declared) && Number(declared) > limit) {
    cancelBody();
    throw new BinaryPreviewError("too-large");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      if (signal.aborted) throw aborted();
      const { done, value } = await reader.read();
      if (signal.aborted) throw aborted();
      if (done) break;
      if (!value.byteLength) continue;
      if (value.byteLength > limit - total) {
        cancel();
        throw new BinaryPreviewError("too-large");
      }
      // Retain only admitted bytes, including for slices of a larger buffer.
      total += value.byteLength;
      chunks.push(value.slice());
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }

  const result = new ArrayBuffer(total);
  const bytes = new Uint8Array(result);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (!hasSignature(bytes, kind)) throw new BinaryPreviewError("format");
  return result;
}
