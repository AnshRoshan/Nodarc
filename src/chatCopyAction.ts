export type ChatCopyPhase = "pending" | "copied" | "failed";

// A single explicit action owns one clipboard write, even before React has
// painted its pending state. Scope invalidation abandons feedback, not a
// clipboard write that the browser may already have accepted.
export function createChatCopyAction() {
  let pending: object | null = null;
  return {
    invalidate() { pending = null; },
    async copy(
      text: string,
      getClipboard: () => Pick<Clipboard, "writeText"> | undefined,
      report: (phase: ChatCopyPhase) => void,
    ) {
      if (pending) return;
      const attempt = {};
      pending = attempt;
      report("pending");
      let result: ChatCopyPhase;
      try {
        const clipboard = getClipboard();
        if (typeof clipboard?.writeText !== "function") throw new Error("Clipboard unavailable");
        await clipboard.writeText(text);
        result = "copied";
      } catch {
        result = "failed";
      }
      if (pending !== attempt) return;
      pending = null;
      report(result);
    },
  };
}
