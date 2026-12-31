import type { InvitationEntry } from "./invitationRecipient";

export type InstallOffer = Event & {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

export type InstallPromptPhase = "idle" | "pending" | "unavailable" | "dismissed" | "accepted";
type Snapshot = Readonly<{ offer: InstallOffer | null; installed: boolean; promptPhase: InstallPromptPhase }>;

/** Capture early browser install offers for this page, before React loads.
 * Do not intercept offers during invitation-only or blocked entry. A later
 * explicit return to the workspace enables capture once. Unsubscribing a
 * React observer (including StrictMode) must not discard a page-owned offer.
 */
export function createInstallOffers(
  target: EventTarget, entry: Pick<InvitationEntry, "getSnapshot" | "subscribe">,
) {
  let snapshot: Snapshot = { offer: null, installed: false, promptPhase: "idle" };
  let pending: InstallOffer | null = null;
  const subscribers = new Set<() => void>();
  const claimed = new WeakSet<InstallOffer>();
  const publish = (next: Snapshot) => {
    snapshot = next;
    subscribers.forEach((notify) => notify());
  };
  const onOffer = (event: Event) => {
    const offer = event as InstallOffer;
    if (typeof offer.prompt !== "function") return;
    event.preventDefault(); // Only the explicit Install action invokes prompt().
    if (claimed.has(offer) || snapshot.offer === offer) return;
    publish({ offer, installed: false, promptPhase: pending ? "pending" : "idle" });
  };
  const onInstalled = () => publish({ offer: null, installed: true, promptPhase: pending ? "pending" : "idle" });
  const activate = () => {
    if (entry.getSnapshot().kind !== "workspace") return false;
    target.addEventListener("beforeinstallprompt", onOffer);
    target.addEventListener("appinstalled", onInstalled);
    return true;
  };
  if (!activate()) {
    const unsubscribe = entry.subscribe(() => {
      if (activate()) unsubscribe();
    });
  }

  const claim = (offer: InstallOffer) => {
    if (pending || snapshot.offer !== offer || claimed.has(offer)) return false;
    claimed.add(offer);
    return true;
  };
  // The banner and Settings may both show this same page-owned offer. Claim
  // and mark it pending synchronously before the native prompt, then retire
  // only that offer. A newer event or appinstalled is never overwritten by
  // an older completion. Accepting a prompt is not installation confirmation.
  const promptOnce = async (offer: InstallOffer) => {
    if (!claim(offer)) return;
    pending = offer;
    publish({ ...snapshot, promptPhase: "pending" });
    let result: InstallPromptPhase = "unavailable";
    try {
      await offer.prompt();
      const choice = await offer.userChoice;
      if (choice.outcome === "accepted" || choice.outcome === "dismissed") result = choice.outcome;
    } catch { /* A native offer is one-use, including when prompting fails. */ }
    finally {
      pending = null;
      if (snapshot.offer === offer) publish({ ...snapshot, offer: null, promptPhase: result });
      else publish({ ...snapshot, promptPhase: "idle" });
    }
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (notify: () => void) => {
      subscribers.add(notify);
      return () => { subscribers.delete(notify); };
    },
    claim,
    promptOnce,
    retire: (offer: InstallOffer) => {
      if (snapshot.offer === offer) publish({ ...snapshot, offer: null });
    },
  };
}

export type InstallOffers = ReturnType<typeof createInstallOffers>;
