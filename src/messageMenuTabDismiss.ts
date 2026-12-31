/**
 * Own only this open, portalled message menu. Native capture precedes
 * Chakra's bubble-phase Tab handler, which otherwise prevents navigation
 * without dismissing. The library restores the trigger after close.
 */
export function bindMessageMenuTabDismiss(menu: EventTarget, close: () => void): () => void {
  let listening = true;
  function cleanup() {
    if (!listening) return;
    listening = false;
    menu.removeEventListener("keydown", onKeyDown, { capture: true });
  }
  function onKeyDown(event: Event) {
    const key = event as KeyboardEvent;
    if (!listening || key.key !== "Tab" || key.isComposing ||
        key.ctrlKey || key.altKey || key.metaKey) return;
    // Shift+Tab dismisses as well. Do not allow the default action to
    // traverse focus inside this now-closed menu or reach Chakra's trap.
    event.preventDefault();
    event.stopPropagation();
    cleanup();
    close();
  }
  menu.addEventListener("keydown", onKeyDown, { capture: true });
  return cleanup;
}
