import { Box, Button, Flex, Text, VStack } from "@chakra-ui/react";
import { useEffect, useRef, useState } from "react";
import type { Group } from "./api";
import { audienceReasons, GroupAudience, GroupAudienceUnavailable, readGroupAudience } from "./groupAudienceClient";
import { MembershipScope } from "./groupMembershipClient";

type Props = {
  scope: MembershipScope;
  groupScope: Group["scope"];
  onAccessLost: (scope: MembershipScope) => void;
};

type Result =
  | { state: "loading" | "unavailable" }
  | { state: "ready"; audience: GroupAudience; checkedAt: number };

const scopeLabels = {
  personal: "Personal group",
  org: "Organization-wide group",
  group: "Restricted shared group",
};

// Keep the summary in this visible dialog only. It is not an access grant,
// notification-recipient list, identity directory or a permanent guarantee.
export default function GroupAudiencePanel({ scope, groupScope, onAccessLost }: Props) {
  const [result, setResult] = useState<Result>({ state: "loading" });
  const [revision, setRevision] = useState(0);
  const loss = useRef(onAccessLost);
  loss.current = onAccessLost;

  useEffect(() => {
    let stopped = false;
    let sequence = 0;
    let running: AbortController | null = null;
    async function refresh() {
      if (stopped) return;
      const id = ++sequence;
      running?.abort();
      setResult({ state: "loading" });
      if (document.hidden) return;
      const controller = new AbortController();
      running = controller;
      const current = () => !stopped && id === sequence && !controller.signal.aborted;
      try {
        const audience = await readGroupAudience(scope, groupScope, controller.signal);
        if (current()) setResult({ state: "ready", audience, checkedAt: Date.now() });
      } catch (error) {
        if (!current()) return;
        setResult({ state: "unavailable" });
        if (error instanceof GroupAudienceUnavailable && error.groupAccessLost) loss.current(scope);
      }
    }
    void refresh();
    // Re-check when returning to the tab, and do not retain an old audience
    // as current after a refresh fails. A hidden dialog does no network work.
    const timer = window.setInterval(refresh, 30000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      stopped = true;
      running?.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [scope.groupId, scope.orgId, scope.actorEmail, scope.actorRole, groupScope, revision]);

  const snapshot = result.state === "ready" ? result : null;
  return (
    <Box border="1px solid" borderColor="surface.border" borderRadius="md" p={3} mb={3}>
      <Flex align="center" justify="space-between" gap={2} mb={2}>
        <Text fontWeight="semibold" fontSize="sm">Who can access</Text>
        <Button size="xs" variant="ghost" isDisabled={result.state === "loading"} onClick={() => setRevision(r => r + 1)}>
          Refresh audience
        </Button>
      </Flex>
      {result.state === "loading" && <Text role="status" fontSize="xs" color="ink.muted">Checking current audience…</Text>}
      {result.state === "unavailable" && <Text role="status" fontSize="xs" color="ink.muted">
        Audience information is unavailable. Refresh to check again.
      </Text>}
      {snapshot && (
        <VStack align="stretch" spacing={1} fontSize="xs">
          <Text color="ink.base" fontWeight="medium">{scopeLabels[snapshot.audience.scope]}</Text>
          <Text color="ink.base"><Text as="span" fontWeight="bold">{snapshot.audience.effectiveOrgAccounts}</Text> organization accounts can access this group.</Text>
          {snapshot.audience.enrolledOrgAccounts != null &&
            <Text color="ink.muted">{snapshot.audience.enrolledOrgAccounts} are explicitly enrolled (already included in the count above).</Text>}
          {snapshot.audience.scope === "personal" &&
            <Text color="ink.muted">Personal groups are private from other ordinary organization members, not from authorized managers.</Text>}
          {snapshot.audience.administratorsCanAccess &&
            <Text color="ink.muted">Organization managers may access this group without explicit enrollment.</Text>}
          {snapshot.audience.instanceOwnerCanAccess &&
            <Text color="ink.muted">Instance-owner access also applies; instance-owner accounts are not included in the count.</Text>}
          <Text color="ink.base">{audienceReasons[snapshot.audience.reason]}</Text>
          <Text color="ink.subtle">Checked at {new Date(snapshot.checkedAt).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})}. Access can change; this is not a count of readers or online people.</Text>
        </VStack>
      )}
    </Box>
  );
}
