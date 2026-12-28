import { useLayoutEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import { createChatHistoryPagination } from "./chatHistoryClient";
import type { ChatHistoryScope, ChatHistoryView } from "./chatHistoryPagination";
import { createChatReplySender } from "./chatReplyClient";
import { createChatSearchContext } from "./chatSearchContextClient";
import type { SearchContextView } from "./chatSearchContext";
import { createChatSearchController } from "./chatSearchClient";
import type { ChatSearchView } from "./chatSearchController";

type Tools = {
  scope: ChatHistoryScope;
  history: ReturnType<typeof createChatHistoryPagination>;
  search: ReturnType<typeof createChatSearchController>;
  searchContext: ReturnType<typeof createChatSearchContext>;
  reply: ReturnType<typeof createChatReplySender>;
};

// Each mounted conversation owns one abortable controller set. Re-entering the
// same IDs later must never make a prior request current again (including
// React StrictMode's setup/cleanup/setup and a denied session's Retry).
export function useConversationTools(
  viewer: string, orgId: number, kind: "group" | "dm", id: number | null,
  active: MutableRefObject<boolean>, onDenied: () => void,
  beforePrepend: () => void,
) {
  const tools = useRef<Tools | null>(null);
  const [history, setHistory] = useState<ChatHistoryView | null>(null);
  const [search, setSearch] = useState<ChatSearchView | null>(null);
  const [searchContext, setSearchContext] = useState<SearchContextView | null>(null);
  useLayoutEffect(() => {
    if (id == null) return;
    const lifetime = new AbortController();
    const scope: ChatHistoryScope = {
      viewer, orgId, target: { kind, id }, signal: lifetime.signal,
      isCurrent: () => active.current && !lifetime.signal.aborted,
    };
    function lost() {
      active.current = false;
      lifetime.abort();
      onDenied();
    }
    let context: ReturnType<typeof createChatSearchContext> | null = null;
    const searchController = createChatSearchController(scope, state => {
      if (!scope.isCurrent()) return;
      if (state.status === "unavailable") { lost(); return; }
      context?.reconcile();
      setSearch(state);
    });
    context = createChatSearchContext(scope, () => searchController.current.results, state => {
      if (!scope.isCurrent()) return;
      if (state.status === "denied") { lost(); return; }
      setSearchContext(state);
    });
    setSearchContext(null);
    tools.current = {
      scope,
      history: createChatHistoryPagination(scope, state => {
        if (!scope.isCurrent()) return;
        if (state.status === "unavailable") { lost(); return; }
        if (state.change === "prepend" && state.prependedCount > 0) beforePrepend();
        setHistory(state);
      }),
      search: searchController,
      searchContext: context,
      reply: createChatReplySender(scope),
    };
    return () => { lifetime.abort(); tools.current = null; };
  }, [viewer, orgId, kind, id, active, onDenied, beforePrepend]);
  return { tools, history, search, searchContext };
}
