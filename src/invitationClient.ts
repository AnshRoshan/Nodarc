import { captureInvitationRecipient, createInvitationEntry, invitationRequests, type InvitationScope, type InvitationView } from "./invitationRecipient";

/** Call at browser bootstrap, before ANY API or analytics request. Produces a
 * transient recipient controller only after the history entry is scrubbed;
 * caller separately displays preview and obtains explicit redeem consent. */
export function captureCurrentInvitation(scope: InvitationScope, changed?: (view: InvitationView) => void) {
  return captureInvitationRecipient({ location: window.location, history: window.history }, scope,
    invitationRequests(window.fetch.bind(window)), changed);
}

/** Own the invitation flow for the original page, independently of React's
 * StrictMode subscription lifecycle. There is no automatic preview or submit. */
export function captureBrowserInvitationEntry() {
  const entry = createInvitationEntry(window, invitationRequests(window.fetch.bind(window)));
  if (entry.getSnapshot().kind !== "workspace") {
    window.addEventListener("pagehide", entry.abandon);
    window.addEventListener("popstate", entry.addressChanged);
    window.addEventListener("hashchange", entry.addressChanged);
    const unsubscribe = entry.subscribe(() => {
      if (entry.getSnapshot().kind === "workspace") {
        window.removeEventListener("pagehide", entry.abandon);
        window.removeEventListener("popstate", entry.addressChanged);
        window.removeEventListener("hashchange", entry.addressChanged);
        unsubscribe();
      }
    });
  }
  return entry;
}
