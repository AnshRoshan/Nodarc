// Only explicit denial/absence ends a board visit. A network error, server
// failure or revision conflict is not proof that the board is unavailable.
export class BoardUnavailableError extends Error {
  constructor() {
    super("This board is no longer available.");
  }
}

export function requireBoardAccess(res: Response): void {
  if ([401, 403, 404].includes(res.status)) throw new BoardUnavailableError();
}

export async function loadBoard(file: { id: number }, signal?: AbortSignal) {
  if (signal?.aborted) throw new BoardUnavailableError();
  const res = await fetch(`/api/files/${file.id}/raw`, {
    credentials: "include",
    cache: "no-store",
    signal,
  });
  requireBoardAccess(res);
  if (!res.ok) throw new Error("Could not load board");
  return {
    text: await res.text(),
    revision: Number(res.headers.get("x-cortex-revision") ?? 0),
  };
}

export async function saveBoard(
  fileId: number,
  scene: string,
  revision: number,
  signal?: AbortSignal,
) {
  // Serialization may have finished after a read revoked this visit.
  if (signal?.aborted) throw new BoardUnavailableError();
  const res = await fetch(`/api/files/${fileId}/blob`, {
    method: "PUT",
    credentials: "include",
    signal,
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Cortex-Revision": String(revision),
    },
    body: scene,
  });
  requireBoardAccess(res);
  if (!res.ok) throw new Error("Could not save board");
  const result = await res.json() as { ok: true; revision: number };
  return Number.isFinite(result.revision) ? result.revision : revision;
}
