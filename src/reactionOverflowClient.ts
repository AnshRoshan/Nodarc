import { encFetch } from "./crypto";
import type { ReactionPageFetcher } from "./reactionOverflowController";

/** Send only the authorized message locator and explicit ordinal cursor.
 * Viewer identity, scope callbacks and local state never leave the browser. */
export const fetchReactionPage: ReactionPageFetcher = (scope, offset, signal) =>
  encFetch("/api/reaction/page", {
    method: "POST",
    body: { kind: scope.target.kind === "group" ? "ws" : "dm", msg_id: scope.messageId, offset },
    signal,
  });
