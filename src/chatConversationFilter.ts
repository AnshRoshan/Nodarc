// These are presentation-only filters over the current authorized conversation
// list. Reading or changing the filter does not advance any read marker.
export type ConversationFilter = "people" | "groups" | "all" | "unread";

export function conversationMatchesFilter(
  filter: ConversationFilter,
  kind: "dm" | "group",
  unread: number | undefined,
): boolean {
  switch (filter) {
    case "people": return kind === "dm";
    case "groups": return kind === "group";
    case "unread": return (unread ?? 0) > 0;
    case "all": return true;
  }
}

export function emptyConversationLabel(filter: ConversationFilter, hasQuery: boolean): string {
  if (filter === "unread")
    return hasQuery ? "No unread chats match your search." : "No unread chats.";
  if (hasQuery) return "No chats match your search.";
  switch (filter) {
    case "people": return "No one else in your org yet.";
    case "groups": return "No groups yet — create one to start chatting.";
    case "all": return "No chats yet.";
  }
}
