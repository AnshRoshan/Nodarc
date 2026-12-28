type WorkspacePath = { workspace_id: number; path: string };

/** Resolve only files visible in this document's current workspace. */
export function workspaceLinkTarget<T extends WorkspacePath>(
  href: string | undefined,
  source: WorkspacePath | undefined,
  files: readonly T[],
): { file: T; suffix: string } | undefined {
  if (!source || !href || /^(?:[a-z][a-z\d+.-]*:|[?#]|\/\/)/i.test(href))
    return;
  const split = href.search(/[?#]/);
  const encodedPath = split < 0 ? href : href.slice(0, split);
  let path: string;
  try {
    path = decodeURIComponent(encodedPath);
  } catch {
    return;
  }
  if (
    !path ||
    path.includes("\\") ||
    path.startsWith("//") ||
    /[\u0000-\u001f\u007f]/.test(path) ||
    path.endsWith("/")
  ) return;
  const parts = path.startsWith("/") ? [] : source.path.split("/").slice(0, -1);
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) return;
      parts.pop();
    } else parts.push(segment);
  }
  if (!parts.length || parts[parts.length - 1] === ".keep") return;
  const normalized = parts.join("/");
  const file = files.find(
    (candidate) =>
      candidate.workspace_id === source.workspace_id &&
      candidate.path === normalized,
  );
  return file ? { file, suffix: split < 0 ? "" : href.slice(split) } : undefined;
}
