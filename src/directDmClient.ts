import { encFetch } from "./crypto";
import * as transport from "./directDmTransfer";
import {
  DirectDmController, directDmRequests, type DirectDmScope, type DirectDmView,
} from "./directDmSignaling";

/** Instantiate only for an explicitly opened, visible authenticated DM panel.
 * The panel must abort/dispose synchronously on scope changes and separately
 * obtain explicit direct-IP consent for invitation and acceptance. */
export function createDirectDmController(scope: DirectDmScope, changed?: (view: DirectDmView) => void) {
  return new DirectDmController(scope, directDmRequests(scope, encFetch), transport, changed);
}


// Separate discovery probe; GET only. It cannot authorize a peer or act on
// the offered manifest and shares no state with an opened transfer panel.
export function readDirectDmOfferStatus(scope: DirectDmScope, signal: AbortSignal) {
  return directDmRequests(scope, encFetch)(undefined, signal);
}
