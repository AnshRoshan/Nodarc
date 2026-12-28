import { encFetch } from "./crypto";
import { ChatSearchController, chatSearchRequests, type ChatSearchScope, type ChatSearchView } from "./chatSearchController";

/** Explicit search, scoped to the same keyed ChatSession as live chat. */
export function createChatSearchController(scope: ChatSearchScope, notify?: (view: ChatSearchView) => void) {
  return new ChatSearchController(scope, chatSearchRequests(scope, encFetch), notify);
}
