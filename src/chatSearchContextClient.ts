import { encFetch } from "./crypto";
import { chatHistoryRequests, type ChatHistoryScope } from "./chatHistoryPagination";
import { ChatSearchContext, type SearchContextView } from "./chatSearchContext";

/** Separate from timeline pagination; never inserts context into live chat. */
export function createChatSearchContext(scope: ChatHistoryScope,
  hits: () => readonly { id: number }[], notify: (view: SearchContextView) => void) {
  return new ChatSearchContext(scope, hits, chatHistoryRequests(scope, encFetch, true), notify);
}
