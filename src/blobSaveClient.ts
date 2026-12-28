// Isolate the revisioned binary write protocol so callers can distinguish a
// real CAS conflict from an arbitrary server, parser or network error.
export class BlobSaveConflictError extends Error {
  constructor() {
    super("This file changed since it was loaded.");
    this.name = "BlobSaveConflictError";
  }
}

export async function saveFileBlob(
  fileId: number,
  bytes: Uint8Array,
  revision: number,
): Promise<number> {
  const res = await fetch(`/api/files/${fileId}/blob`, {
    method: "PUT",
    credentials: "include",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Cortex-Revision": String(revision),
    },
    body: bytes,
  });
  if (res.status === 409) throw new BlobSaveConflictError();
  if (!res.ok) {
    let message = res.statusText;
    try {
      const body = await res.json();
      if (body?.error) message = body.error;
    } catch {
      // Preserve the existing fallback if the error body isn't JSON.
    }
    throw new Error(message);
  }
  const result = (await res.json()) as { ok: true; revision: number };
  return Number.isFinite(result.revision) ? result.revision : revision;
}
