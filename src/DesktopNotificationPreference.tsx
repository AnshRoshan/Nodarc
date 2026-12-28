import { Badge, Box, Button, Flex, Text } from "@chakra-ui/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import useLocalStorageState from "use-local-storage-state";

import {
  browserNotificationPermission,
  desktopPreferenceKey,
} from "./desktopNotifications";

export function useDesktopNotificationOptIn(scope?: string) {
  const [stored, setStored] = useLocalStorageState<boolean>(
    desktopPreferenceKey(scope),
    { defaultValue: false },
  );
  return [!!scope && stored === true, setStored] as const;
}

export default function DesktopNotificationPreference({
  scope,
  silent,
}: {
  scope?: string;
  silent: boolean;
}) {
  const [enabled, setEnabled] = useDesktopNotificationOptIn(scope);
  const [permission, setPermission] = useState(browserNotificationPermission);
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState(false);
  const live = useRef(false);
  const inFlight = useRef(false);
  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    function update() {
      setPermission(browserNotificationPermission());
    }
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  async function toggle() {
    if (!scope || inFlight.current) return;
    setProblem(false);
    if (enabled) {
      setEnabled(false);
      return;
    }
    if (silent) return;
    const current = browserNotificationPermission();
    if (current === "unavailable" || current === "denied") {
      setPermission(current);
      return;
    }
    inFlight.current = true;
    setAsking(true);
    try {
      // Only this explicit Settings click can trigger the browser prompt.
      const result =
        current === "granted"
          ? current
          : await window.Notification.requestPermission();
      if (!live.current) return;
      setPermission(browserNotificationPermission());
      if (
        result === "granted" &&
        browserNotificationPermission() === "granted"
      ) {
        setEnabled(true);
      }
    } catch {
      if (live.current) setProblem(true);
    } finally {
      inFlight.current = false;
      if (live.current) setAsking(false);
    }
  }

  const available = permission === "granted" || permission === "default";
  const label = !scope
    ? "Choose a workspace first"
    : permission === "unavailable"
      ? "Unavailable"
      : permission === "denied"
        ? "Blocked by browser"
        : enabled && permission === "granted"
          ? silent
            ? "Paused by silent mode"
            : "Enabled"
          : "Off";

  return (
    <Box className="cx-setrow" py={3}>
      <Flex align="center" justify="space-between" gap={3} wrap="wrap">
        <Box flex={1} minW="190px">
          <Flex gap={2} align="center" wrap="wrap">
            <Text fontSize="sm" fontWeight={600}>
              Desktop notifications
            </Text>
            <Badge
              variant="subtle"
              colorScheme={label === "Enabled" ? "brand" : "gray"}
            >
              {label}
            </Badge>
          </Flex>
          <Text fontSize="xs" color="ink.subtle" mt={1}>
            Optional alerts for unread activity while this page is open but
            hidden or unfocused. Alerts hide message content and names. This is
            not push delivery; browsers may pause background tabs.
          </Text>
        </Box>
        <Button
          size="sm"
          variant="outline"
          isLoading={asking}
          isDisabled={!scope || asking || (!enabled && (silent || !available))}
          onClick={() => void toggle()}
        >
          {enabled ? "Turn off desktop alerts" : "Enable desktop alerts"}
        </Button>
      </Flex>
      <Box aria-live="polite" fontSize="xs" color="ink.muted" mt={1}>
        {!scope
          ? "Desktop alerts can be enabled from an active organization's workspace."
          : permission === "denied"
            ? "Allow notifications in your browser's site settings to enable them."
            : permission === "unavailable"
              ? "This browser or connection does not support document notifications."
              : silent
                ? "Silent mode suppresses desktop alerts."
                : "Your choice applies only to this account and organization on this browser."}
        {problem && (
          <Text color="state.bad" role="alert" mt={1}>
            Could not request permission. Check the browser's site settings.
          </Text>
        )}
      </Box>
    </Box>
  );
}
