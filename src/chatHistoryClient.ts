import { encFetch } from "./crypto";
import { ChatHistoryPagination, chatHistoryRequests, type ChatHistoryScope, type ChatHistoryView } from "./chatHistoryPagination";

/** Attach to a keyed authenticated ChatSession. The caller feeds accepted
 * recent snapshots and invokes loadOlder only on an explicit history action. */
export function createChatHistoryPagination(scope: ChatHistoryScope, notify?: (view: ChatHistoryView) => void) {
  return new ChatHistoryPagination(scope, chatHistoryRequests(scope, encFetch, true), notify);
}
