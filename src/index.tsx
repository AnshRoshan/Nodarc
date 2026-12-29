import { captureBrowserInvitationEntry } from "./invitationClient";
import { createInstallOffers } from "./installOffers";

// Scrub invitation capability fragments synchronously BEFORE importing the
// application, its API consumers, service worker registration or editor/wasm.
const invitation = captureBrowserInvitationEntry();
const installOffers = createInstallOffers(window, invitation);
void import("./mount").then(({ mount }) => mount(invitation, installOffers));
