import { ChakraProvider, ColorModeScript } from "@chakra-ui/react";
// Self-hosted variable fonts (CSP is font-src 'self'; no CDN) — the design
// system's Inter/JetBrains Mono stack now actually renders as designed.
import "@fontsource-variable/inter";
import "@fontsource-variable/inter/wght-italic.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import AuthGate from "./AuthGate";
import BrowserChrome from "./BrowserChrome";
import type { InvitationEntry } from "./invitationRecipient";
import type { InstallOffers } from "./installOffers";
import "./index.css";
import theme from "./theme";
import UpdateBanner from "./UpdateBanner";
import { InstallOffersContext } from "./InstallOnDevice";

export function mount(invitation: InvitationEntry, installOffers: InstallOffers) {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <ColorModeScript initialColorMode={theme.config.initialColorMode} />
      <ChakraProvider theme={theme}>
        <BrowserChrome />
        <InstallOffersContext.Provider value={installOffers}>
          <AuthGate invitation={invitation}>
            <UpdateBanner installOffers={installOffers} />
          </AuthGate>
        </InstallOffersContext.Provider>
      </ChakraProvider>
    </StrictMode>,
  );
}
