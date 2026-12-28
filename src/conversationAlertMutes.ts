// Presentation preference only, deliberately never persisted. An opaque
// workspace-visit identity prevents A -> B -> A from restoring old choices.
export class ConversationAlertMutes {
  private visit: object | null = null;
  private available = new Set<string>();
  private muted = new Set<string>();

  reconcile(visit: object | null, available: ReadonlySet<string>): boolean {
    let changed = false;
    if (this.visit !== visit) {
      changed = this.muted.size > 0;
      this.muted.clear();
      this.visit = visit;
    }
    this.available = visit ? new Set(Array.from(available)) : new Set();
    this.muted.forEach(key => {
      if (!this.available.has(key)) {
        this.muted.delete(key);
        changed = true;
      }
    });
    return changed;
  }

  isMuted(visit: object | null, key: string): boolean {
    return !!visit && this.visit === visit && this.available.has(key) && this.muted.has(key);
  }

  // A stale selection or removed conversation cannot change this visit.
  toggle(visit: object | null, key: string): boolean | null {
    if (!visit || this.visit !== visit || !this.available.has(key)) return null;
    if (this.muted.has(key)) {
      this.muted.delete(key);
      return false;
    }
    this.muted.add(key);
    return true;
  }

  clearChoices() { this.muted.clear(); }
}
