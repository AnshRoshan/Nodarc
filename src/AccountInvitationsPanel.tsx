import { Box, Button, Flex, FormControl, FormHelperText, FormLabel, Input, Text, VStack } from "@chakra-ui/react";
import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { canShareInvitations, invitationClipboardWriter, InvitationManager, managerTransport, normalizeInviteUsername, type ManagerScope } from "./invitationManager";

type View = InvitationManager["current"];

/** Parent supplies an exact, freshly resolved administrator + org key.
 * Mount anew on role, actor or organization changes. Never renders a token. */
export function AccountInvitationsPanel({ scope }: { scope: ManagerScope }) {
  const [view, setView] = useState<View>({ phase: "idle", rows: [] });
  const [raw, setRaw] = useState("");
  const [confirm, setConfirm] = useState<string | null>(null);
  const controller = useRef<InvitationManager | null>(null);
  const origin = window.location.origin;
  const secure = canShareInvitations(origin);
  const clipboardWriter = invitationClipboardWriter(navigator.clipboard,
    typeof ClipboardItem === "undefined" ? undefined : ClipboardItem);
  useLayoutEffect(() => {
    let mounted = true;
    function close() {
      controller.current?.dispose();
      controller.current = null;
    }
    function reset() {
      close();
      setView({ phase: "idle", rows: [] });
      setRaw(""); setConfirm(null);
    }
    function resume() {
      reset();
      if (document.visibilityState !== "visible") return;
      const client: InvitationManager = new InvitationManager(scope, managerTransport(window.fetch.bind(window)),
        (): boolean => mounted && document.visibilityState === "visible" && controller.current === client,
        setView);
      controller.current = client;
      // Visibility recovery deliberately requires a new explicit list read.
    }
    resume();
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pagehide", reset);
    window.addEventListener("pageshow", resume);
    return () => {
      mounted = false;
      close();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pagehide", reset);
      window.removeEventListener("pageshow", resume);
    };
  }, [scope.email, scope.role, scope.actorId, scope.orgId, scope.orgName]);

  const busy = view.phase === "busy";
  const ready = view.phase === "ready";
  const username = normalizeInviteUsername(raw);
  const alreadyPending = username !== null && view.rows.some(row => row.username === username);
  // Preserve the reviewed username on a refusal or unconfirmed write so the
  // manager can refresh and check status. Only clear after an admitted issue.
  useLayoutEffect(() => {
    if (view.share) setRaw(previous => normalizeInviteUsername(previous) === view.share?.username ? "" : previous);
  }, [view.share]);
  return (
    <Box as="section" aria-label="Account invitations" minW={0}>
      <Flex align="center" justify="space-between" flexWrap="wrap" gap={2} mb={2}>
        <Text fontWeight={650} fontSize="sm">Invite someone to {scope.orgName}</Text>
        <Button size="xs" variant="outline" isDisabled={busy} onClick={() => {
          setConfirm(null); void controller.current?.refresh();
        }}>Refresh pending invitations</Button>
      </Flex>
      <Text fontSize="xs" color="ink.muted" mb={3} lineHeight={1.6}>
        Create a single-use link for a new ordinary member of this organization. The recipient chooses their
        own password. A link expires within 24 hours; nothing is mailed or sent automatically.
      </Text>
      {!secure && <Text color="state.warn" fontSize="xs" mb={3}>Creating and copying links requires HTTPS (or local loopback development).</Text>}
      {secure && !clipboardWriter && <Text color="state.warn" fontSize="xs" mb={3}>
        Clipboard writing is unavailable here. Open this workspace in a browser that supports clipboard access before creating a private link.
      </Text>}
      <Box as="form" onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (username && ready && secure && clipboardWriter && !view.share && !alreadyPending) {
          setConfirm(null);
          void controller.current?.issue(username, origin, "create-link");
        }
      }}>
        <FormControl>
          <FormLabel fontSize="xs" color="ink.muted" mb={1}>New member's login username</FormLabel>
          <Flex gap={2} flexWrap="wrap">
            <Input size="sm" minW="120px" flex="1" autoComplete="off" maxLength={120} value={raw}
              isDisabled={!ready || !secure || !clipboardWriter || !!view.share} onChange={e => setRaw(e.target.value)} />
            <Button size="sm" type="submit" isDisabled={!ready || !secure || !clipboardWriter || !username || !!view.share || alreadyPending}>Create invitation link</Button>
          </Flex>
          {alreadyPending && <FormHelperText fontSize="xs" color="ink.muted" mt={1}>
            The current list has a pending invitation for this username. Refresh to check its status, or explicitly revoke it before creating a new link.
          </FormHelperText>}
          {username && username !== raw && <Text mt={1} fontSize="xs" color="ink.muted">Login username: {username}</Text>}
        </FormControl>
      </Box>
      <Box mt={3} role="status" aria-live="polite" fontSize="xs" color="ink.muted">
        {busy ? "Checking current invitation access…" : view.message ?? (view.phase === "idle" ? "Refresh to view pending invitations and create a link." : "")}
      </Box>
      {view.share && (
        <Box bg="surface.raised" border="1px solid" borderColor="surface.border" borderRadius="md" p={3} mt={3}>
          <Text fontSize="sm" fontWeight={600} wordBreak="break-all">Private link for {view.share.username}</Text>
          <Text fontSize="xs" color="ink.muted" my={2}>Anyone who has this secret link could redeem the account. Share only with your intended recipient.
            A successful copy clears the link from this panel, but your clipboard retains it.</Text>
          <Flex flexWrap="wrap" gap={2}>
            <Button size="sm" isDisabled={!ready || !secure || !clipboardWriter}
              onClick={() => { if (clipboardWriter) void controller.current?.copy(origin, clipboardWriter, "copy-privately"); }}>Copy private link</Button>
            <Button size="sm" variant="ghost" isDisabled={busy} onClick={() => controller.current?.discardLink()}>Discard private link</Button>
          </Flex>
        </Box>
      )}
      {view.rows.length > 0 && (
        <VStack align="stretch" spacing={0} mt={3}>
          {view.rows.map(row => (
            <Flex key={row.id} align="center" flexWrap="wrap" gap={2} py={2.5} borderTop="1px solid" borderColor="surface.border">
              <Box flex={1} minW="120px">
                <Text fontSize="sm" fontWeight={500} wordBreak="break-all">{row.username}</Text>
                <Text fontSize="xs" color="ink.muted">Expires {new Date(row.expires_at * 1000).toLocaleString()}</Text>
              </Box>
              {confirm === row.id ? <>
                <Button size="xs" colorScheme="red" isDisabled={!ready} onClick={() => {
                  setConfirm(null); void controller.current?.revoke(row.id, "confirm-revoke");
                }}>Confirm revoke</Button>
                <Button size="xs" variant="ghost" isDisabled={busy} onClick={() => setConfirm(null)}>Cancel</Button>
              </> : <Button size="xs" variant="ghost" colorScheme="red" aria-label={`Revoke invitation for ${row.username}`} isDisabled={!ready}
                onClick={() => setConfirm(row.id)}>Revoke</Button>}
            </Flex>
          ))}
        </VStack>
      )}
      {ready && !view.rows.length && <Text fontSize="xs" color="ink.muted" mt={3}>No pending invitations in this organization.</Text>}
    </Box>
  );
}
