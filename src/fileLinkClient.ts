import { encFetch } from "./crypto";
import { getMe, getOrg, getWorkspace, type FileRow } from "./api";
import { FileLinkResolver, fileLinkRequests, type FileLinkScope, type FileLocation, readLocatedWorkspace, prepareFileLink } from "./fileLinkResolver";

/** Explicit local link resolution only. Caller supplies exact live scope and
 * must independently navigate/load/verify the authorized destination. */
export function createFileLinkResolver(scope: FileLinkScope) {
  return new FileLinkResolver(scope, fileLinkRequests(encFetch));
}

export function freshFileLinkDestination(scope: FileLinkScope, location: FileLocation) {
  return readLocatedWorkspace(scope, location, getMe, getOrg, getWorkspace);
}

export function freshFileLinkFragment(scope: FileLinkScope, file: FileRow) {
  return prepareFileLink(scope, file, getMe, getOrg, getWorkspace);
}
