// One synchronous action or cancellation per committed dialog opening. Do
// not await async-starting callbacks: those callers own errors and retry flow.
export class DialogAction {
  private consumed = true;
  reset(isOpen: boolean) { this.consumed = !isOpen; }
  finish(action: (() => void) | undefined, onClose: () => void) {
    if (this.consumed) return;
    this.consumed = true;
    try {
      action?.();
    } catch (error) {
      // Preserve the synchronous-error contract: the dialog remains open.
      this.consumed = false;
      throw error;
    }
    onClose();
  }
}

// Leave composition alone, including browsers that report keyCode 229
// instead of isComposing. Consume ordinary repeats without submitting.
export function dialogEnterAction(event: Pick<KeyboardEvent, "key" | "isComposing" | "keyCode" | "repeat">) {
  if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return "ignore";
  return event.repeat ? "consume" : "submit";
}
