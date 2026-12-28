// A toggle is not idempotent. Hold the affected message after a missing
// acknowledgment or a failed post-write read. Only an explicit successful
// scoped refresh releases that hold; it never replays a write.
type Phase = "ready" | "writing" | "review" | "checking";
type Entry = { token: symbol; phase: Phase; revision: number };
type Attempt = { messageId: number; token: symbol };
export type ReactionMutation = { pending: boolean; review: boolean; revision: number };

export function createReactionMutationGuard() {
  const entries = new Map<number, Entry>();
  function current(a: Attempt) {
    const entry = entries.get(a.messageId);
    return entry?.token === a.token ? entry : undefined;
  }
  return {
    snapshot(): Record<number, ReactionMutation> {
      const view: Record<number, ReactionMutation> = {};
      entries.forEach(({ phase, revision }, id) => {
        view[id] = {
          pending: phase === "writing" || phase === "checking",
          review: phase === "review" || phase === "checking",
          revision,
        };
      });
      return view;
    },
    begin(messageId: number): Attempt | null {
      const previous = entries.get(messageId);
      if (!Number.isSafeInteger(messageId) || messageId <= 0 ||
          (previous && previous.phase !== "ready")) return null;
      const token = Symbol();
      entries.set(messageId, { token, phase: "writing", revision: previous?.revision ?? 0 });
      return { messageId, token };
    },
    finish(a: Attempt, fresh: boolean) {
      const entry = current(a);
      if (entry?.phase !== "writing") return;
      entry.phase = fresh ? "ready" : "review";
      if (fresh) entry.revision++;
    },
    review(): Attempt[] {
      // At most one manual refresh at a time; a later uncertainty must be
      // reviewed by a later request, not retroactively admitted by this one.
      const attempts: Attempt[] = [];
      if (Array.from(entries.values()).some(entry => entry.phase === "checking")) return attempts;
      entries.forEach((entry, messageId) => {
        if (entry.phase === "review") {
          entry.phase = "checking";
          entry.token = Symbol();
          attempts.push({ messageId, token: entry.token });
        }
      });
      return attempts;
    },
    finishReview(attempts: Attempt[], fresh: boolean) {
      for (const attempt of attempts) {
        const entry = current(attempt);
        if (entry?.phase !== "checking") continue;
        entry.phase = fresh ? "ready" : "review";
        if (fresh) entry.revision++;
      }
    },
  };
}
