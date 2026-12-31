import { Box, Button, HStack, Switch, Text } from "@chakra-ui/react";
import { useLayoutEffect, useRef, useState } from "react";
import { getViewedPreference, setViewedPreference } from "./chatViewedClient";
import { viewedPreferenceEvents } from "./viewedPreferenceEvents";

type State = "loading" | "enabled" | "disabled" | "unavailable" | "unknown";

/** Explicit per-account server preference; no optimistic enable or local cache. */
export default function ViewedReceiptPreference() {
  const [state,setState] = useState<State>("loading");
  const [saving,setSaving] = useState(false);
  const request = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  function read(explicit = false) {
    if (!mounted.current || request.current) return;
    const controller = new AbortController(); request.current = controller;
    setState("loading");
    void getViewedPreference(controller.signal).then(result => {
      if (mounted.current && !controller.signal.aborted) {
        setState(!result.available ? "unavailable" : result.enabled ? "enabled" : "disabled");
        if (explicit) viewedPreferenceEvents().confirmRead();
      }
    }).catch(() => {
      if (mounted.current && !controller.signal.aborted) setState("unknown");
    }).finally(() => { if (request.current === controller) request.current = null; });
  }
  useLayoutEffect(() => {
    mounted.current = true; read();
    return () => { mounted.current = false; request.current?.abort(); request.current = null; };
  }, []);
  function change(enabled: boolean) {
    if (!mounted.current || request.current || (state !== "enabled" && state !== "disabled")) return;
    const controller = new AbortController(); request.current = controller;
    const settleConsent = viewedPreferenceEvents().beginMutation();
    let confirmed = false;
    setSaving(true);
    void setViewedPreference(enabled,controller.signal).then(result => {
      if (mounted.current && !controller.signal.aborted) {
        confirmed = true;
        setState(!result.available ? "unavailable" : result.enabled ? "enabled" : "disabled");
      }
    }).catch(() => {
      // A write may have completed even if the response was lost. Require an
      // explicit reread before any further preference change.
      if (mounted.current && !controller.signal.aborted) setState("unknown");
    }).finally(() => {
      settleConsent(confirmed && !controller.signal.aborted);
      if (request.current === controller) {
        request.current = null;
        if (mounted.current && !controller.signal.aborted) setSaving(false);
      }
    });
  }
  return <Box>
    <HStack justify="space-between" align="start">
      <Box minW={0}>
        <Text fontSize="sm" fontWeight={600} id="viewed-receipt-preference-label">Share message view receipts</Text>
        <Text fontSize="xs" color="ink.muted" mt={1}>
          Off by default. When enabled, this account reports incoming messages actually visible in the focused group or organization chat.
          Senders see a count among people who share receipts, not names. No direct messages or personal groups.
          Turning this off removes your shared reports.
        </Text>
      </Box>
      <Switch aria-labelledby="viewed-receipt-preference-label" flexShrink={0}
        isChecked={state==="enabled"} isDisabled={saving || state==="loading" || state==="unknown" || state==="unavailable"}
        onChange={event => change(event.currentTarget.checked)} />
    </HStack>
    <Text role="status" fontSize="xs" color="ink.muted" mt={2}>
      {saving ? "Confirming preference…" : state==="unknown" ? "Preference unavailable or change not confirmed. Check again before changing."
        : state==="loading" ? "Checking current preference…" : state==="unavailable" ? "Sharing is unavailable for this account." : state==="enabled" ? "Sharing reports" : "Not sharing reports"}
    </Text>
    {state==="unknown" && <Button size="xs" variant="outline" mt={2} onClick={() => read(true)}>Check preference again</Button>}
  </Box>;
}
