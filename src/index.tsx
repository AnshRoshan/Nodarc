import { captureBrowserInvitationEntry } from "./invitationClient";

// Scrub invitation capability fragments synchronously BEFORE importing the
// application, its API consumers, service worker registration or editor/wasm.
const invitation = captureBrowserInvitationEntry();
void import("./mount").then(({ mount }) => mount(invitation));
