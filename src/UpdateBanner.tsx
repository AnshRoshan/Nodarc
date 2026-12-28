import { BRAND } from "./brand.ts";
import { Box, Button, Flex, Text } from "@chakra-ui/react";
import { useEffect, useRef, useState } from "react";
import { useRegisterSW } from "virtual:pwa-register/react";

type InstallOffer = Event & {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

function isInstalled(): boolean {
  return window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

function hasAppleInstallMenu(): boolean {
  return (navigator as Navigator & { standalone?: boolean }).standalone === false;
}

// In prompt mode this component registers the worker and offers an explicit
// reload. Do not clear an offered update before the worker has acted.
function UpdateBanner() {
  const {
    needRefresh: [needRefresh],
    updateServiceWorker,
  } = useRegisterSW({ immediate: true });
  const [offline, setOffline] = useState(!navigator.onLine);
  const [offlineDismissed, setOfflineDismissed] = useState(false);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [updateError, setUpdateError] = useState(false);
  const [installed, setInstalled] = useState(isInstalled);
  const [offer, setOffer] = useState<InstallOffer | null>(null);
  const [installDismissed, setInstallDismissed] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState(false);
  const updatePending = useRef(false);
  const installPending = useRef(false);

  useEffect(() => {
    const up = () => setOffline(false);
    const down = () => {
      setOffline(true);
      setOfflineDismissed(false);
    };
    const onOffer = (event: Event) => {
      event.preventDefault(); // Present the native prompt only on user action.
      setOffer(event as InstallOffer);
      setInstallDismissed(false);
      setInstallError(false);
    };
    const media = window.matchMedia("(display-mode: standalone)");
    const onMode = () => setInstalled(isInstalled());
    const onInstalled = () => {
      setInstalled(true);
      setOffer(null);
    };
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    window.addEventListener("beforeinstallprompt", onOffer);
    window.addEventListener("appinstalled", onInstalled);
    if (media.addEventListener) media.addEventListener("change", onMode);
    else media.addListener(onMode);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
      window.removeEventListener("beforeinstallprompt", onOffer);
      window.removeEventListener("appinstalled", onInstalled);
      if (media.removeEventListener) media.removeEventListener("change", onMode);
      else media.removeListener(onMode);
    };
  }, []);

  useEffect(() => {
    if (!needRefresh) {
      setUpdateDismissed(false);
      setUpdateError(false);
    }
  }, [needRefresh]);

  async function reload() {
    // Browser reload is deliberate and only attempted once per click.
    if (updatePending.current) return;
    updatePending.current = true;
    setUpdating(true);
    setUpdateError(false);
    try {
      await updateServiceWorker(true);
    } catch {
      setUpdateError(true);
    } finally {
      updatePending.current = false;
      setUpdating(false);
    }
  }

  async function install() {
    if (!offer || installPending.current) return;
    const current = offer;
    installPending.current = true;
    setInstalling(true);
    setInstallError(false);
    try {
      await current.prompt();
      await current.userChoice;
    } catch {
      setInstallError(true);
    } finally {
      // A native offer cannot be used twice, even if dismissed or rejected.
      setOffer((latest) => latest === current ? null : latest);
      installPending.current = false;
      setInstalling(false);
    }
  }

  const canInstall = !installed && !installDismissed &&
    (offer !== null || hasAppleInstallMenu() || installError || installing);
  // Dismissing one notification never suppresses a different notification.
  // An offline dismissal lasts only until the next offline interval; a
  // waiting update remains available when connectivity returns.
  const mode = offline
    ? offlineDismissed ? null : "offline"
    : needRefresh && !updateDismissed
      ? "update"
      : canInstall ? "install" : null;
  if (!mode) return null;

  const text = mode === "offline"
    ? "You're offline. Reconnect to your server to open or save your work."
    : mode === "update"
      ? updateError ? "Couldn't apply the update. Save your work and try again."
        : "A new version is ready. Save your work before reloading."
      : offer || installing
        ? `Install ${BRAND.name} for quick access from your device.`
        : installError
          ? "The install prompt isn't available. Check your browser's install menu."
          : `To install ${BRAND.name}, use Share, then Add to Home Screen if available.`;

  return (
    <Flex
      position="fixed"
      bottom="calc(env(safe-area-inset-bottom, 0px) + 12px)"
      left="50%"
      transform="translateX(-50%)"
      zIndex="banner"
      align="center"
      flexWrap="wrap"
      gap={2}
      px={3}
      py={2}
      w="calc(100% - 24px)"
      maxW="520px"
      bg="surface.panel"
      border="1px solid"
      borderColor="surface.border"
      borderRadius="lg"
      boxShadow="lg"
    >
      <Flex align="center" gap={2} flex="1 1 188px" minW={0}>
        <Box
          boxSize="7px"
          borderRadius="full"
          flexShrink={0}
          bg={mode === "offline" ? "state.warn" : "accent.base"}
          aria-hidden="true"
        />
        <Text role="status" aria-live="polite" fontSize="sm" color="ink.base" lineHeight={1.4}>
          {text}
        </Text>
      </Flex>
      <Flex align="center" justify="flex-end" gap={1} flex="0 0 auto" flexWrap="wrap" ml="auto">
        {mode === "update" && (
          <Button size="sm" minH="44px" colorScheme="brand" isLoading={updating} onClick={() => void reload()}>
            {updateError ? "Try again" : "Reload"}
          </Button>
        )}
        {mode === "install" && offer && (
          <Button size="sm" minH="44px" colorScheme="brand" isLoading={installing} onClick={() => void install()}>
            Install
          </Button>
        )}
        <Button
          size="sm"
          minH="44px"
          variant="ghost"
          color="ink.subtle"
          isDisabled={mode === "update" ? updating : mode === "install" && installing}
          onClick={() => {
            if (mode === "update") setUpdateDismissed(true);
            else if (mode === "offline") setOfflineDismissed(true);
            else setInstallDismissed(true);
          }}
          aria-label={mode === "update" ? "Dismiss update" : mode === "offline" ? "Dismiss offline notice" : "Dismiss install notice"}
        >
          Dismiss
        </Button>
      </Flex>
    </Flex>
  );
}

export default UpdateBanner;
