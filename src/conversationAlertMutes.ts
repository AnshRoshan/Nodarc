// Presentation preferences only, deliberately never persisted. An opaque
// workspace-visit identity prevents A -> B -> A from restoring old choices.
export type ConversationAlertMode = "default" | "mentions" | "muted";
type GeneralAlertMode = "all" | "mentions" | "silent";

// A conversation preference can only narrow the general settings. It never
// opts into a delivery channel or enables messages that were globally silent.
export function effectiveConversationAlertMode(
  general: GeneralAlertMode,
  local: ConversationAlertMode,
): GeneralAlertMode {
  if (general === "silent" || local === "muted") return "silent";
  if (general === "mentions" || local === "mentions") return "mentions";
  return general === "all" ? "all" : "silent";
}

export function conversationAlertModeTightened(
  before: ConversationAlertMode,
  after: ConversationAlertMode,
): boolean {
  const order: Record<ConversationAlertMode, number> = { default: 0, mentions: 1, muted: 2 };
  return order[after] > order[before];
}

export class ConversationAlertModes {
  private visit: object | null = null;
  private available = new Set<string>();
  private choices = new Map<string, ConversationAlertMode>();

  reconcile(visit: object | null, available: ReadonlySet<string>): boolean {
    let changed = false;
    if (this.visit !== visit) {
      changed = this.choices.size > 0;
      this.choices.clear();
      this.visit = visit;
    }
    this.available = visit ? new Set(Array.from(available)) : new Set();
    this.choices.forEach((_, key) => {
      if (!this.available.has(key)) {
        this.choices.delete(key);
        changed = true;
      }
    });
    return changed;
  }

  mode(visit: object | null, key: string): ConversationAlertMode {
    return visit && this.visit === visit && this.available.has(key)
      ? this.choices.get(key) ?? "default" : "default";
  }

  // A stale selection or removed conversation cannot change this visit.
  setMode(visit: object | null, key: string, mode: ConversationAlertMode): boolean | null {
    if (!visit || this.visit !== visit || !this.available.has(key)) return null;
    if (mode !== "default" && mode !== "mentions" && mode !== "muted") return null;
    if (this.mode(visit, key) === mode) return false;
    if (mode === "default") this.choices.delete(key);
    else this.choices.set(key, mode);
    return true;
  }

  clearChoices() { this.choices.clear(); }
}
