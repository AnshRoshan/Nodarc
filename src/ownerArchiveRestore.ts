// Match the existing import-all content-length limit. This checks the selected
// ZIP's compressed upload size only, not its contents, validity or restore scope.
export const OWNER_ARCHIVE_UPLOAD_LIMIT = 256 * 1024 * 1024;

export function archiveSelectionProblem(file: Pick<File, "size">): string | null {
  if (!Number.isSafeInteger(file.size) || file.size <= 0) return "Choose a nonempty export archive.";
  if (file.size > OWNER_ARCHIVE_UPLOAD_LIMIT) return "This archive exceeds the 256 MiB upload limit. Larger installations need a separate whole-volume backup and recovery plan.";
  return null;
}

export class OwnerArchiveRejected extends Error {}

// Only recognizable, ordinary pre-replacement errors may release the local
// visit lock. In particular the existing server maps errors from work *after*
// committing the control database to 400 "import failed; nothing changed".
// That status/message is not proof of refusal, and must not reach the UI.
function preReplacementRefusal(status: number, body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || !("error" in body) || typeof body.error !== "string") return null;
  const error = body.error;
  if (status === 400) {
    switch (error) {
      case "not a valid export archive": return "The file is not a recognized export ZIP.";
      case "missing manifest.json": return "The server could not read the archive manifest.";
      case "unrecognized or incomplete export format": return "The server did not recognize a complete supported export format.";
      case "organization archive names no organization": return "The organization archive does not identify an organization.";
    }
  }
  if (status === 401 && error === "unauthorized") return "The owner session was refused. Sign in again before reviewing a restore.";
  if (status === 403 && error === "forbidden") return "The server refused permission to restore this instance.";
  if (status === 409 && /^this archive holds one organization and a restore replaces everything; this instance also holds [1-9][0-9]* — export the whole instance instead \([\s\S]+\)$/.test(error)) {
    return "A single-organization archive cannot be restored beside other organizations. Review a whole-instance backup or an isolated restore instead.";
  }
  return null;
}

// A network failure, unknown status, incomplete or malformed response cannot
// prove that a destructive restore didn't commit. Never replay a request.
export async function requestOwnerArchiveRestore(file: File, send: typeof fetch = fetch): Promise<void> {
  const problem = archiveSelectionProblem(file);
  if (problem) throw new OwnerArchiveRejected(problem);
  const response = await send("/api/admin/import-all", {
    method: "POST",
    credentials: "include",
    // Prevent fetch from following a redirect and resending the archive body.
    // A rejected redirect still leaves the outcome unconfirmed.
    redirect: "error",
    headers: { "Content-Type": "application/zip" },
    body: file,
  });
  if (response.redirected || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new Error("Restore acknowledgement missing");
  }
  if (![200, 400, 401, 403, 409].includes(response.status)) throw new Error("Restore acknowledgement missing");
  let body: unknown;
  try { body = await response.json(); }
  catch { throw new Error("Restore acknowledgement missing"); }
  if (response.status === 200 && body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 1 && "ok" in body && body.ok === true) return;
  const refusal = preReplacementRefusal(response.status, body);
  if (refusal) throw new OwnerArchiveRejected(refusal);
  throw new Error("Restore acknowledgement missing");
}

export type OwnerArchiveRestoreState =
  | { kind: "idle" | "pending" | "confirmed" | "uncertain" }
  | { kind: "rejected"; message: string };

export function canReviewArchiveRestore(state: OwnerArchiveRestoreState): boolean {
  return state.kind === "idle" || state.kind === "rejected";
}

// The instance survives owner-console section changes. This is a local UX
// guard, not a server lease, a cross-tab lock, or a durable outcome record.
export class OwnerArchiveRestoreVisit {
  private current: OwnerArchiveRestoreState = { kind: "idle" };
  get state(): OwnerArchiveRestoreState { return this.current; }

  async submit(file: File, restore: (file: File) => Promise<void>): Promise<OwnerArchiveRestoreState | null> {
    if (!canReviewArchiveRestore(this.current)) return null;
    const problem = archiveSelectionProblem(file);
    if (problem) {
      this.current = { kind: "rejected", message: problem };
      return this.current;
    }
    this.current = { kind: "pending" };
    try {
      await restore(file);
      this.current = { kind: "confirmed" };
    } catch (error) {
      this.current = error instanceof OwnerArchiveRejected
        ? { kind: "rejected", message: error.message }
        : { kind: "uncertain" };
    }
    return this.current;
  }
}
