import { Box, Button, Stack, Text } from "@chakra-ui/react";
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { BRAND } from "./brand";
import type { InstallOffers } from "./installOffers";

export const InstallOffersContext = createContext<InstallOffers | null>(null);
const empty = { offer: null, installed: false, promptPhase: "idle" } as const;
const emptySnapshot = () => empty;
const emptySubscribe = () => () => {};

function installedAppMode(): boolean {
  return window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
}
export function hasAppleInstallMenu(): boolean {
  return (navigator as Navigator & { standalone?: boolean }).standalone === false;
}
export function useInstalledAppMode(): boolean {
  const [installed, setInstalled] = useState(installedAppMode);
  useEffect(() => {
    const media = window.matchMedia("(display-mode: standalone)");
    const onMode = () => setInstalled(installedAppMode());
    if (media.addEventListener) media.addEventListener("change", onMode);
    else media.addListener(onMode);
    onMode();
    return () => {
      if (media.removeEventListener) media.removeEventListener("change", onMode);
      else media.removeListener(onMode);
    };
  }, []);
  return installed;
}

/** A durable path back to the page-owned browser installation offer even
 * after the optional global notice was dismissed. Never invokes a prompt
 * on mount, makes a network request, persists anything, or changes caches. */
export default function InstallOnDevice() {
  const store = useContext(InstallOffersContext);
  const {offer, installed, promptPhase} = useSyncExternalStore(store?.subscribe ?? emptySubscribe, store?.getSnapshot ?? emptySnapshot);
  const appMode = useInstalledAppMode();
  const pending = promptPhase === "pending";
  const secure = window.isSecureContext;
  const headingId = useId();
  const requestedHere = useRef(false), statusNode = useRef<HTMLParagraphElement>(null);
  // If consuming this page's native offer removes the button, return keyboard
  // focus to the status only when focus is otherwise lost. Never take focus
  // from another control or a request started by the global notice.
  useLayoutEffect(() => {
    if (!requestedHere.current || pending) return;
    requestedHere.current = false;
    if ((!offer || appMode || installed) && document.activeElement === document.body)
      statusNode.current?.focus({preventScroll:true});
  }, [pending, offer, appMode, installed]);
  const status = appMode ? `You're using ${BRAND.name} in its installed app window.`
    : installed ? "Your browser reported that this web app was installed. Look for its icon on your device."
    : pending ? "Waiting for your browser's install prompt."
    : promptPhase === "accepted" ? "Your browser accepted the install request; installation has not been confirmed."
    : promptPhase === "unavailable" ? "The install prompt could not be opened. Check your browser's install menu."
    : promptPhase === "dismissed" ? "Install prompt dismissed. You can use the browser menu if available."
    : offer && secure ? "A browser install offer is available."
    : !secure ? "Open your instance over HTTPS (or localhost for development) for browser installation."
    : "A direct install prompt is not currently available. Your browser may still offer installation or a home-screen shortcut.";
  return <Stack as="section" aria-labelledby={headingId} spacing={3}>
    <Box>
      <Text as="h3" id={headingId} fontSize="sm" fontWeight={600}>Install on this device</Text>
      <Text fontSize="sm" color="ink.muted" mt={1}>Open your self-hosted workspace from a home-screen or desktop icon. This is a web app, not a separate native application.</Text>
    </Box>
    <Text ref={statusNode} tabIndex={-1} fontSize="sm" role="status" aria-live="polite">{status}</Text>
    {!appMode && !installed && secure && offer && store && <Button type="button" alignSelf="flex-start" maxW="100%" minH="44px" colorScheme="brand"
      aria-label={`Install ${BRAND.name}`} aria-busy={pending} isLoading={pending} loadingText="Waiting" isDisabled={pending} onClick={() => { requestedHere.current = true; void store.promptOnce(offer); }}>
      Install {BRAND.name}
    </Button>}
    {!appMode && !installed && <Box fontSize="sm" color="ink.muted">
      <Text fontWeight="medium" color="ink.base" mb={1}>Browser menu</Text>
      <Text>On iPhone or iPad, open Share, then Add to Home Screen if offered. On Android or desktop, look for Install app or Add to Home Screen in the browser menu. Availability depends on your browser.</Text>
    </Box>}
    <Text fontSize="xs" color="ink.muted">Your workspace still needs a connection to its server. Installation does not download private documents or messages for offline use.</Text>
  </Stack>;
}
