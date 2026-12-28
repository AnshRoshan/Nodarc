type ExplorerFile = {
  workspace_id: number;
  path: string;
  mime: string | null;
};

export type ExplorerFileType = "all" | "pages" | "boards" | "sheets";

export function isFolderMarker(path: string) {
  return path === ".keep" || path.endsWith("/.keep");
}

function matchesType(file: ExplorerFile, type: ExplorerFileType) {
  if (type === "all") return true;
  if (isFolderMarker(file.path)) return false;
  switch (type) {
    case "pages":
      return /\.(md|markdown)$/i.test(file.path);
    case "boards":
      return /\.board$/i.test(file.path);
    case "sheets":
      return (
        /\.(xlsx|xls|xlsm|csv)$/i.test(file.path) ||
        [
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "application/vnd.ms-excel",
          "text/csv",
        ].includes(file.mime ?? "")
      );
  }
}

/** Local workspace paths only; matching a folder includes its descendants. */
export function filterExplorerFiles<T extends ExplorerFile>(
  files: readonly T[],
  workspaceId: number,
  search: string,
  type: ExplorerFileType,
): T[] {
  const query = search.trim().toLowerCase();
  return files.filter((file) => {
    if (file.workspace_id !== workspaceId || !matchesType(file, type)) {
      return false;
    }
    const path = isFolderMarker(file.path)
      ? file.path.slice(0, Math.max(0, file.path.lastIndexOf("/")))
      : file.path;
    return path.toLowerCase().includes(query);
  });
}

/** Never guess among multiple fuzzy matches when Enter is pressed. */
export function explorerOpenMatch<T extends ExplorerFile>(
  files: readonly T[],
  search: string,
): T | undefined {
  const candidates = files.filter((file) => !isFolderMarker(file.path));
  if (candidates.length === 1) return candidates[0];
  const query = search.trim().toLowerCase();
  const exact = candidates.filter((file) => file.path.toLowerCase() === query);
  return exact.length === 1 ? exact[0] : undefined;
}
