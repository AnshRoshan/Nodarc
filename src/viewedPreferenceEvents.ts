/** Ephemeral in-window consent change events. No recipient, account identity,
 * message ID, preference value, or persistent storage is ever attached. */
const invalidated = "nodarc:viewed-preference-invalidated";
const confirmed = "nodarc:viewed-preference-confirmed";

export function createViewedPreferenceEvents(target: EventTarget) {
  const pending = new Set<symbol>();
  const emit = (name: string) => target.dispatchEvent(new Event(name));
  return {
    isPending: () => pending.size > 0,
    beginMutation() {
      const token = Symbol();
      pending.add(token);
      emit(invalidated);
      // Single-use settlement; an uncertain response never confirms consent.
      return (known: boolean) => {
        if (!pending.delete(token)) return;
        if (known && pending.size === 0) emit(confirmed);
      };
    },
    confirmRead() {
      if (pending.size === 0) emit(confirmed);
    },
    subscribe(onInvalidated: () => void, onConfirmed: () => void) {
      target.addEventListener(invalidated,onInvalidated);
      target.addEventListener(confirmed,onConfirmed);
      return () => {
        target.removeEventListener(invalidated,onInvalidated);
        target.removeEventListener(confirmed,onConfirmed);
      };
    },
  };
}
let browserEvents: ReturnType<typeof createViewedPreferenceEvents> | undefined;
export function viewedPreferenceEvents() {
  return browserEvents ??= createViewedPreferenceEvents(window);
}
