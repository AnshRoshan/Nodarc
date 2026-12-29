import type { InvitationEntry } from "./invitationRecipient";

export type InstallOffer = Event & {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

type Snapshot = Readonly<{ offer: InstallOffer | null; installed: boolean }>;

/** Capture early browser install offers for this page, before React loads.
 * Do not intercept offers during invitation-only or blocked entry. A later
 * explicit return to the workspace enables capture once. Unsubscribing a
 * React observer (including StrictMode) must not discard a page-owned offer.
 */
export function createInstallOffers(
  target: EventTarget, entry: Pick<InvitationEntry, "getSnapshot" | "subscribe">,
) {
  let snapshot: Snapshot = { offer: null, installed: false };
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
    publish({ offer, installed: false });
  };
  const onInstalled = () => publish({ offer: null, installed: true });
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

  return {
    getSnapshot: () => snapshot,
    subscribe: (notify: () => void) => {
      subscribers.add(notify);
      return () => { subscribers.delete(notify); };
    },
    claim: (offer: InstallOffer) => {
      if (snapshot.offer !== offer || claimed.has(offer)) return false;
      claimed.add(offer);
      return true;
    },
    retire: (offer: InstallOffer) => {
      if (snapshot.offer === offer) publish({ ...snapshot, offer: null });
    },
  };
}

export type InstallOffers = ReturnType<typeof createInstallOffers>;
