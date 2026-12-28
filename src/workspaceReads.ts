/** Errors from the workspace file-list endpoint only. Do not surface response bodies. */
export class WorkspaceReadError extends Error {
  readonly status: number | null;
  constructor(status: number | null) {
    super("Could not read workspace files.");
    this.status = status;
  }
}
export type WorkspaceReadProblem = "retryable" | "denied" | "unavailable";

function readProblem(error: unknown): WorkspaceReadProblem {
  if (!(error instanceof WorkspaceReadError)) return "unavailable";
  const status = error.status;
  if (status === 401 || status === 403 || status === 404) return "denied";
  if (status === null || status === 408 || status === 425 || status === 429 ||
      (status >= 500 && status < 600)) return "retryable";
  return "unavailable";
}

/** One visit to a workspace. Returning to the same ID starts a new visit. */
export class WorkspaceReads {
  private issued = 0;
  private accepted = 0;
  private generation = 0;

  readonly workspaceId: number | null;
  constructor(workspaceId: number | null) {
    this.workspaceId = workspaceId;
  }

  /** Deliver only in the current visit, and never regress after a newer read.
   * The publication guard also fences React state updaters executed later. */
  async read<
    T extends { workspace: { id: number }; files: { workspace_id: number }[] },
  >(
    current: () => WorkspaceReads | null,
    fetch: (id: number) => Promise<T>,
    publish: (detail: T, stillCurrent: () => boolean) => void,
    unavailable: (stillCurrent: () => boolean, problem: WorkspaceReadProblem, stillVisit: () => boolean) => void,
  ): Promise<void> {
    const id = this.workspaceId;
    if (id === null || current() !== this) return;
    const ordinal = ++this.issued;
    const generation = this.generation;
    const stillVisit = () => current() === this;
    const accept = () => {
      if (!stillVisit() || generation !== this.generation || ordinal <= this.accepted) return false;
      this.accepted = ordinal;
      return true;
    };
    const stillCurrent = () => stillVisit() && ordinal === this.accepted;

    let detail: T;
    try {
      detail = await fetch(id);
    } catch (error) {
      if (accept()) {
        const problem = readProblem(error);
        // A pre-denial response, even one issued later, cannot reauthorize
        // a file list. Admission now requires a read *started* after the loss.
        if (problem !== "retryable") this.generation++;
        unavailable(stillCurrent, problem, stillVisit);
      }
      return;
    }
    // A response must identify this exact workspace, including its file rows.
    if (
      detail?.workspace?.id !== id ||
      !Array.isArray(detail.files) ||
      detail.files.some((f) => f?.workspace_id !== id)
    )
      return;
    if (accept()) publish(detail, stillCurrent);
  }
}

/** Conceal a snapshot from a prior visit even before the next read resolves. */
export function visibleWorkspace<T>(
  snapshot: { visit: WorkspaceReads; detail: T } | null,
  visit: WorkspaceReads,
): T | null {
  return snapshot?.visit === visit ? snapshot.detail : null;
}
