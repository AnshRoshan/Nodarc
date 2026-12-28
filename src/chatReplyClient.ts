import { encFetch } from "./crypto";
import { ChatReplySender, chatReplyRequests, type ChatReplyScope } from "./chatReplySender";

/** Instantiate for the keyed authenticated conversation. Caller explicitly
 * selects an admitted parent and sends; no automatic mutation or retry. */
export function createChatReplySender(scope: ChatReplyScope) {
  return new ChatReplySender(scope, chatReplyRequests(scope, encFetch));
}
