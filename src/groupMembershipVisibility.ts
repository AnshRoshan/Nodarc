/** A new visit on each visible return. pagehide takes precedence even when
 * the browser still reports visible (e.g. back/forward cache transitions). */
export function watchMembershipVisibility(
  doc: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">,
  win: Pick<Window, "addEventListener" | "removeEventListener">,
  start: (controller: AbortController) => void,
  suspend: () => void,
): () => void {
  let current: AbortController | null = null;
  let away = false;
  function reconcile() {
    if (away || doc.visibilityState !== "visible") {
      if (current) {
        current.abort();
        current = null;
        suspend();
      }
    } else if (!current) {
      current = new AbortController();
      start(current);
    }
  }
  const hide = () => { away = true; reconcile(); };
  const show = () => { away = false; reconcile(); };
  doc.addEventListener("visibilitychange", reconcile);
  win.addEventListener("pagehide", hide);
  win.addEventListener("pageshow", show);
  reconcile();
  return () => {
    doc.removeEventListener("visibilitychange", reconcile);
    win.removeEventListener("pagehide", hide);
    win.removeEventListener("pageshow", show);
    current?.abort();
  };
}
