import type { FileRow, Me, OrgData, WorkspaceDetail } from "./api";

const PREFIX = "#cortex-file=";
export type FileLinkScope = {
  /** Local authenticated identity, never encoded in the fragment or request. */
  viewer: string;
  role: "root" | "admin" | "user";
  orgId: number | null;
  groupId: number | null;
  workspaceId: number | null;
  signal: AbortSignal;
  /** Must check this exact account/org/scope incarnation, including A→B→A. */
  isCurrent: () => boolean;
};
export type FileLocation = Readonly<{
  org_id: number; group_id: number; workspace_id: number; file_id: number; doc_id: string;
}>;
export type FileLinkContext = Omit<FileLinkScope, "signal" | "isCurrent">;
export type FileLinkResult =
  | { location: null }
  | { location: FileLocation; isCurrent: () => boolean };

type Locate = (docId: string, signal: AbortSignal) => Promise<unknown>;
type EncFetch = (path: string, opts: { method: "POST"; body: unknown; signal: AbortSignal }) => Promise<unknown>;

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function canonical(value: unknown): value is string {
  return typeof value === "string" && value.length === 32 && /^[a-f0-9]{32}$/.test(value);
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function validScope(s: FileLinkScope): boolean {
  return typeof s.viewer === "string" && s.viewer.length > 0 &&
    (s.role === "root" || s.role === "admin" || s.role === "user") &&
    (positive(s.orgId) || (s.role === "root" && s.orgId === null)) &&
    (s.groupId === null || (positive(s.groupId) && positive(s.orgId))) &&
    (s.workspaceId === null || (positive(s.workspaceId) && positive(s.groupId)));
}
function currentScope(s: FileLinkScope): boolean {
  try { return validScope(s) && !s.signal.aborted && s.isCurrent(); } catch { return false; }
}

/** Parse only an exact local application fragment from an explicitly opened
 * same-origin context. Never normalize, decode, or follow a URL. */
export function parseFileLinkFragment(value: string): string | null {
  if (typeof value !== "string" || !value.startsWith(PREFIX)) return null;
  const id = value.slice(PREFIX.length);
  return canonical(id) ? id : null;
}

function workspaceMatches(scope: FileLinkScope, detail: WorkspaceDetail): boolean {
  return currentScope(scope) && positive(scope.orgId) && positive(scope.groupId) &&
    positive(scope.workspaceId) && detail?.workspace?.id === scope.workspaceId &&
    detail.workspace.group_id === scope.groupId && Array.isArray(detail.files) &&
    detail.files.every((f) => f?.workspace_id === scope.workspaceId);
}
function uniqueFile(detail: WorkspaceDetail, id: number): FileRow | undefined {
  const matches = detail.files.filter((f) => f.id === id);
  if (matches.length !== 1) return undefined;
  const selected = matches[0];
  return detail.files.filter((f) => f.doc_id === selected.doc_id).length === 1 ? selected : undefined;
}

/** Create a relative local fragment only from a selected file in a freshly
 * authorized current workspace snapshot. No guessed IDs, path fallback,
 * clipboard, or public sharing action. The caller owns snapshot freshness. */
export function fileLinkFragment(scope: FileLinkScope, detail: WorkspaceDetail, fileId: number): string | null {
  if (!positive(fileId) || !workspaceMatches(scope, detail)) return null;
  const file = uniqueFile(detail, fileId);
  return file && canonical(file.doc_id) ? PREFIX + file.doc_id : null;
}

/** The existing encrypted cookie-authenticated API. The document ID is in the
 * request body only; no ACL mutation, redirect, or other network destination. */
export function fileLinkRequests(fetch: EncFetch): Locate {
  return (docId, signal) => {
    if (!canonical(docId)) throw new Error("Invalid file link");
    return fetch("/api/file-links/resolve", { method: "POST", body: { doc_id: docId }, signal });
  };
}
function locationFrom(value: unknown, docId: string): FileLocation | null {
  if (!record(value) || Object.keys(value).length !== 1 || !record(value.location)) return null;
  const v = value.location;
  if (Object.keys(v).length !== 5 || !positive(v.org_id) || !positive(v.group_id) ||
      !positive(v.workspace_id) || !positive(v.file_id) || v.doc_id !== docId || !canonical(v.doc_id)) return null;
  return Object.freeze({ org_id: v.org_id, group_id: v.group_id, workspace_id: v.workspace_id,
    file_id: v.file_id, doc_id: v.doc_id });
}

/** Location is an invitation to perform an ordinary authorized workspace read,
 * NOT permission to open a file. After explicit navigation, verify a fresh
 * destination scope and workspace snapshot; refuse moves/copies/recreations
 * that no longer match both the file row and stable identifier. */
export function matchLocatedFile(
  location: FileLocation, destination: FileLinkScope, detail: WorkspaceDetail,
): FileRow | null {
  if (!location || !canonical(location.doc_id) || !positive(location.file_id) ||
      !workspaceMatches(destination, detail) || destination.orgId !== location.org_id ||
      destination.groupId !== location.group_id || destination.workspaceId !== location.workspace_id) return null;
  const file = uniqueFile(detail, location.file_id);
  return file?.doc_id === location.doc_id ? file : null;
}

/** One resolver per current authenticated scope. Call only on explicit link
 * opening. Every new request invalidates the preceding result, including a
 * previously successful one. No location caching or automatic navigation. */
export class FileLinkResolver {
  private scope: FileLinkScope;
  private locate: Locate;
  private disposed = false;
  private ordinal = 0;
  private pending: AbortController | undefined;
  constructor(scope: FileLinkScope, locate: Locate) {
    this.scope = { ...scope };
    this.locate = locate;
    if (!currentScope(scope)) this.disposed = true;
    else scope.signal.addEventListener("abort", this.dispose, { once: true });
  }
  private active(): boolean {
    return !this.disposed && currentScope(this.scope);
  }
  cancel = () => {
    this.ordinal++;
    const pending = this.pending;
    this.pending = undefined;
    pending?.abort();
  };
  dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    this.cancel();
    this.scope.signal.removeEventListener("abort", this.dispose);
  };

  async resolve(fragment: string): Promise<FileLinkResult> {
    this.cancel();
    const ordinal = this.ordinal;
    const docId = parseFileLinkFragment(fragment);
    if (!docId || !this.active()) return { location: null };
    const pending = new AbortController();
    this.pending = pending;
    const isCurrent = () => this.active() && this.ordinal === ordinal && !pending.signal.aborted;
    try {
      const response = await this.locate(docId, pending.signal);
      if (!isCurrent()) return { location: null };
      const location = locationFrom(response, docId);
      // A non-root viewer is bound to the current assigned organization.
      // Root may receive an authorized cross-org location, but it remains
      // merely a proposal that requires a separate explicit switch/load.
      if (!location || (this.scope.role !== "root" && location.org_id !== this.scope.orgId)) return { location: null };
      return { location, isCurrent };
    } catch {
      // Missing, forbidden, stale, failed and malformed links are uniformly
      // unavailable; never expose raw transport errors or resource metadata.
      return { location: null };
    } finally {
      if (this.pending === pending) this.pending = undefined;
    }
  }
}

/** Permit only the canonical fragment or the exact root URL copied by this
 * installation. Do not interpret arbitrary URLs, escapes, redirects or paths. */
export function localFileLinkInput(value: string, origin: string): string | null {
  const localPrefix = origin + "/";
  const fragment = value.startsWith(localPrefix) ? value.slice(localPrefix.length) : value;
  return parseFileLinkFragment(fragment) ? fragment : null;
}

/** A browser link only offers a dialog. No resolution occurs on navigation.
 * Preserve unrelated hashes and never reinterpret other path/query fields. */
export function incomingFileLink(location: Pick<Location, "pathname" | "search" | "hash">): string | null {
  return location.pathname === "/" && location.search === "" && location.hash.startsWith(PREFIX)
    ? location.hash : null;
}

type ReadMe = (signal: AbortSignal) => Promise<Me | null>;
type ReadOrg = (orgId: number | undefined, signal: AbortSignal) => Promise<OrgData>;
type ReadWorkspace = (workspaceId: number, signal: AbortSignal) => Promise<WorkspaceDetail>;
export type LocatedWorkspace = { org: OrgData; detail: WorkspaceDetail; file: FileRow };

/** For an explicit opening/copy action, freshly load ordinary authorized
 * metadata and match the proposed location. This is a staged destination, not
 * a change of organization or a permission grant. The caller must commit the
 * verified destination into the same live navigation incarnation. */
export async function readLocatedWorkspace(
  source: FileLinkScope, location: FileLocation, readMe: ReadMe, readOrg: ReadOrg, readWorkspace: ReadWorkspace,
): Promise<LocatedWorkspace | null> {
  const stillCurrent = () => currentScope(source);
  if (!stillCurrent() || !positive(location.org_id) || !positive(location.group_id) ||
      !positive(location.workspace_id) || !positive(location.file_id) || !canonical(location.doc_id) ||
      (source.role !== "root" && source.orgId !== location.org_id)) return null;
  try {
    const me = await readMe(source.signal);
    if (!stillCurrent() || !me || me.role !== source.role || typeof me.email !== "string" || !me.email)
      return null;
    if (source.role === "root" && source.viewer !== `root:${me.email}`) return null;
    const org = await readOrg(source.role === "root" ? location.org_id : undefined, source.signal);
    if (!stillCurrent() || org.org?.id !== location.org_id || !Array.isArray(org.groups) ||
        !Array.isArray(org.workspaces) || !Array.isArray(org.members)) return null;
    if (source.role !== "root" && !org.members.some(m =>
      source.viewer === `user:${m.id}` && m.role === source.role && m.email === me.email)) return null;
    const groups = org.groups.filter(g => g.id === location.group_id);
    const workspaces = org.workspaces.filter(w => w.id === location.workspace_id);
    if (groups.length !== 1 || groups[0].org_id !== location.org_id ||
        workspaces.length !== 1 || workspaces[0].group_id !== location.group_id) return null;
    const detail = await readWorkspace(location.workspace_id, source.signal);
    if (!stillCurrent()) return null;
    // Account changes in another tab may replace the HTTP session cookie while
    // the local React view has not yet refreshed. Recheck immediately before
    // offering this staged destination or revealing a link.
    const freshMe = await readMe(source.signal);
    if (!stillCurrent() || !freshMe || freshMe.email !== me.email || freshMe.role !== me.role) return null;
    const file = matchLocatedFile(location, {
      ...source, orgId: location.org_id, groupId: location.group_id, workspaceId: location.workspace_id,
      isCurrent: stillCurrent,
    }, detail);
    return file ? { org, detail, file } : null;
  } catch { return null; }
}

/** Never create a share reference from a stale row or a copied/recreated file. */
export async function prepareFileLink(
  source: FileLinkScope, file: FileRow, readMe: ReadMe, readOrg: ReadOrg, readWorkspace: ReadWorkspace,
): Promise<string | null> {
  if (!positive(source.orgId) || !positive(source.groupId) || !positive(source.workspaceId) ||
      file.workspace_id !== source.workspaceId) return null;
  const verified = await readLocatedWorkspace(source, {
    org_id: source.orgId, group_id: source.groupId, workspace_id: source.workspaceId,
    file_id: file.id, doc_id: file.doc_id,
  }, readMe, readOrg, readWorkspace);
  return verified ? fileLinkFragment(source, verified.detail, file.id) : null;
}
