import {
  AlertDialog, AlertDialogBody, AlertDialogContent, AlertDialogFooter,
  AlertDialogHeader, AlertDialogOverlay, Box, Button, Center, Checkbox, Flex,
  HStack, Icon, Input, Spinner, Text, VStack,
} from "@chakra-ui/react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { VscAccount, VscSearch } from "react-icons/vsc";
import type { Group, GroupDetail } from "./api";
import { watchMembershipVisibility } from "./groupMembershipVisibility";
import GroupAudiencePanel from "./GroupAudiencePanel";
import GroupPurposePanel from "./GroupPurposePanel";
import { GroupInvitationsPanel } from "./GroupInvitationsPanel";
import {
  changeMembership, eligible, isBulkEnrollment, membershipAccountLabel, selectableEnrollmentIds, MembershipAction, MembershipScope,
  MembershipSnapshot, MembershipUnavailable, readMembership,
} from "./groupMembershipClient";

type Props = {
  groupName: string;
  groupScope: Group["scope"];
  scope: MembershipScope;
  onClose: () => void;
  onChanged: (detail: GroupDetail) => void;
  onLeft: (scope: MembershipScope) => void;
};

// One mounted dialog = one visit. The parent keys this component by the
// selected group AND actor; every request belongs to that visit.
export default function GroupMembershipDialog({
  groupName, groupScope, scope, onClose, onChanged, onLeft,
}: Props) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const bulkHeading = useRef<HTMLHeadingElement>(null);
  const live = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const [visibleVisit, setVisibleVisit] = useState<number | null>(null);
  const [snapshot, setSnapshot] = useState<MembershipSnapshot | null>(null);
  const [loading, setLoading] = useState(groupScope === "group");
  const [membershipBusy, setBusy] = useState(false);
  const purposeLock = useRef(false);
  const [purposeSaving, setPurposeSavingState] = useState(false);
  const setPurposeSaving = useCallback((saving: boolean) => {
    purposeLock.current = saving; setPurposeSavingState(saving);
  }, []);
  const busy = membershipBusy || purposeSaving;
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState("");
  const [action, setAction] = useState<MembershipAction | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const endSelection = () => { setSelecting(false); setSelected(new Set()); };
  const target = action && action.kind !== "leave" && !isBulkEnrollment(action)
    ? snapshot?.roster.find(m => m.id === action.memberId) : null;

  const targetLabel = target ? membershipAccountLabel(target) : "";

  useLayoutEffect(() => {
    let generation = 0;
    let interrupted = false;
    let purposeInterrupted = false;
    const stop = watchMembershipVisibility(document, window, controller => {
      live.current = controller;
      setVisibleVisit(++generation);
      if (interrupted) setNotice("A membership change may have completed. Check the current members before taking another action.");
      else if (purposeInterrupted) setNotice("A purpose change may have completed. Review the current group purpose.");
      interrupted = false; purposeInterrupted = false;
      if (groupScope === "group") void refresh(controller, generation > 1);
    }, () => {
      // The old confirmation and roster cannot be reused after a hidden
      // visit. A submitted write may already have reached the server.
      interrupted = locked.current; purposeInterrupted = purposeLock.current;
      live.current = null;
      locked.current = false;
      setVisibleVisit(null); setBusy(false); setPurposeSaving(false); setSnapshot(null);
      setAction(null); setNotice(""); setQuery(""); endSelection();
    });
    return () => { stop(); live.current = null; };
  }, [scope.groupId, scope.orgId, scope.actorEmail, scope.actorRole, groupScope]);

  async function refresh(controller: AbortController, changed = false, priorNotice?: string) {
    const current = () => live.current === controller && !controller.signal.aborted;
    if (!current()) return;
    setSnapshot(null); endSelection();
    setLoading(true);
    try {
      const next = await readMembership(scope, controller.signal);
      if (!current()) return;
      setSnapshot(next);
      if (changed) onChanged(next.detail);
    } catch (error) {
      if (!current()) return;
      if (error instanceof MembershipUnavailable && error.groupAccessLost) {
        onLeft(scope);
        return;
      }
      const problem = error instanceof MembershipUnavailable
        ? "Group access is unavailable." : "Could not load group membership. Try again.";
      setNotice(priorNotice ? `${priorNotice} ${problem}` : problem);
    } finally {
      if (current()) setLoading(false);
    }
  }

  useEffect(() => {
    if (isBulkEnrollment(action)) bulkHeading.current?.focus();
    else if (action) confirmRef.current?.focus();
  }, [action]);

  async function submit() {
    const controller = live.current;
    if (!controller || !snapshot || !action || locked.current || purposeLock.current || !eligible(snapshot, action)) return;
    locked.current = true;
    setBusy(true);
    setNotice("");
    const current = () => live.current === controller && !controller.signal.aborted;
    try {
      await changeMembership(scope, snapshot, action, controller.signal);
      if (!current()) return;
      setAction(null);
      if (action.kind === "leave") {
        // Never wait for an additional request before clearing the old rooms.
        onLeft(scope);
        return;
      }
      setNotice(action.kind === "transfer" ? "Ownership transferred. The previous owner remains a member." :
        action.kind === "add" ? "Member added." : isBulkEnrollment(action) ? "Members added." : "Member removed.");
      await refresh(controller, true);
    } catch (error) {
      if (!current()) return;
      setAction(null);
      const message = error instanceof Error ? error.message : "Membership could not be confirmed.";
      setNotice(message);
      // Re-resolve access and authoritative membership. Do not retry the write.
      // A lost actor may also prevent the refresh; retain the reviewed batch's
      // partial-operation notice instead of replacing it with only the read error.
      await refresh(controller, true, isBulkEnrollment(action) ? message : undefined);
    } finally {
      if (current()) {
        locked.current = false;
        setBusy(false);
      }
    }
  }

  const shown = snapshot?.roster.filter(m =>
    (snapshot.canManage || snapshot.detail.member_ids.includes(m.id)) &&
    (!query.trim() || (m.name + " " + m.email).toLowerCase().includes(query.trim().toLowerCase()))
  ) ?? [];
  const ownerId = snapshot?.detail.group.created_by;
  const groupLabel = snapshot?.detail.group.name ?? (groupScope === "group" ? "" : groupName);
  const reviewedIds = isBulkEnrollment(action) ? new Set(action.memberIds) : null;
  const confirmLabel = action?.kind === "transfer" ? "Transfer ownership" :
    action?.kind === "leave" ? "Leave group" : action?.kind === "add" ? "Add member" :
      action?.kind === "add_all" ? "Add everyone" : action?.kind === "add_selected" ? "Add selected" : "Remove member";
  const candidates = snapshot?.roster.filter(m => m.id !== ownerId && !snapshot.detail.member_ids.includes(m.id))
    .map(m => m.id) ?? [];
  const selectable = snapshot ? selectableEnrollmentIds(snapshot) : new Set<number>();
  const selectedIds = snapshot?.roster.filter(m => selected.has(m.id) && selectable.has(m.id)).map(m => m.id) ?? [];

  if (visibleVisit == null) return null;

  return (
    <AlertDialog key={visibleVisit} isOpen leastDestructiveRef={closeRef} onClose={() => { if (!locked.current && !purposeLock.current) onClose(); }}
      closeOnEsc={!busy} closeOnOverlayClick={!busy} isCentered>
      <AlertDialogOverlay bg="blackAlpha.600">
        <AlertDialogContent bg="surface.panel" border="1px solid" borderColor="surface.border" mx={4}>
          <AlertDialogHeader fontSize="md">
            <HStack spacing={2}><Icon as={VscAccount} /><Text>{groupScope === "group" ? "Members" : "Group access"}{groupLabel && ` · ${groupLabel}`}</Text></HStack>
          </AlertDialogHeader>
          <AlertDialogBody maxH="360px" overflowY="auto">
            {!action && !membershipBusy && (groupScope !== "group" || snapshot) &&
              <GroupAudiencePanel scope={scope} groupScope={groupScope} onAccessLost={onLeft} />}
            {!action && !membershipBusy && (groupScope === "org" || (groupScope === "group" && snapshot)) &&
              <GroupPurposePanel key={JSON.stringify([scope.groupId, scope.orgId, scope.actorEmail, scope.actorRole, groupScope])}
                scope={{ ...scope, groupScope }} onSavingChange={setPurposeSaving} />}
            {groupScope === "group" && <Text fontSize="xs" color="ink.subtle" mb={3}>
              Enrolled members can access this group and its workspaces. Organization managers and the instance owner may also have access.
            </Text>}
            {notice && <Text role="status" fontSize="sm" mb={2}>{notice}</Text>}
            {loading && <HStack role="status" spacing={2}><Spinner size="sm" /><Text fontSize="sm">Loading members…</Text></HStack>}
            {groupScope === "group" && !loading && !snapshot && (
              <Button size="sm" variant="outline" onClick={() => {
                const controller = live.current;
                if (controller && !locked.current) { setNotice(""); void refresh(controller); }
              }}>Try again</Button>
            )}
            {!action && !membershipBusy && groupScope === "group" && snapshot?.canManage &&
              (scope.actorRole === "user" || scope.actorRole === "admin" || scope.actorRole === "root") && (
                <GroupInvitationsPanel key={JSON.stringify([scope.groupId, scope.orgId, snapshot.actorId, scope.actorRole])}
                  scope={{ ...scope, kind: "manager", actorRole: scope.actorRole, actorId: snapshot.actorId }}
                  snapshot={snapshot} />
            )}
            {snapshot && !action && (
              <>
                <Text fontSize="xs" mb={2} color="ink.muted">{snapshot.detail.member_ids.length} enrolled {snapshot.detail.member_ids.length === 1 ? "member" : "members"}</Text>
                <HStack bg="surface.hover" borderRadius="lg" px={2.5} py={1.5} mb={2}>
                  <Icon as={VscSearch} color="ink.subtle" />
                  <Input aria-label="Search people" placeholder="Search people…" variant="unstyled" size="sm" value={query} onChange={e => setQuery(e.target.value)} />
                </HStack>
                {snapshot.canManage && selectable.size > 0 && (
                  selecting ? <Box mb={2}>
                    <Text role="status" fontSize="xs" color="ink.muted" mb={1}>{selected.size} selected for direct membership</Text>
                    <Flex flexWrap="wrap" gap={1}>
                      <Button size="xs" variant="outline" isDisabled={busy || !selectedIds.length || selectedIds.length !== selected.size}
                        onClick={() => setAction({ kind: "add_selected", expectedOwnerId: snapshot.detail.group.created_by, memberIds: selectedIds })}>Review selected accounts</Button>
                      <Button size="xs" variant="ghost" isDisabled={busy || !selected.size} onClick={() => setSelected(new Set())}>Clear selection</Button>
                      <Button size="xs" variant="ghost" isDisabled={busy} onClick={endSelection}>Stop selecting</Button>
                    </Flex>
                  </Box> : <Button size="xs" variant="outline" mb={2} isDisabled={busy}
                    onClick={() => setSelecting(true)}>Select accounts to add</Button>
                )}
                {shown.map(m => {
                  const owner = m.id === ownerId;
                  const enrolled = snapshot.detail.member_ids.includes(m.id);
                  const self = m.id === snapshot.actorId;
                  const account = membershipAccountLabel(m);
                  const actionable = snapshot.canManage && !owner && !self;
                  return (
                    <Flex key={m.id} align="center" justify="space-between" gap={2} py={2}
                      px={1.5} borderRadius="md" _hover={{ bg: "surface.hover" }} wrap="wrap">
                      <HStack spacing={2.5} minW={0} flex={1}>
                        <Center boxSize="32px" borderRadius="full" bg={enrolled ? "brand.500" : "surface.hover"}
                          color={enrolled ? "white" : "ink.muted"} fontSize="xs" fontWeight={700} flexShrink={0}>
                          {(m.name || m.email).charAt(0).toUpperCase()}
                        </Center>
                        <Box minW={0}>
                          <Text fontSize="sm" isTruncated={!actionable || (!!m.name && m.name !== m.email)} overflowWrap="anywhere"><bdi>{m.name || m.email}</bdi>{self ? " (you)" : ""}</Text>
                          {actionable && m.name && m.name !== m.email &&
                            <Text fontSize="xs" color="ink.muted" overflowWrap="anywhere"><bdi>{m.email}</bdi></Text>}
                          <Text fontSize="xs" color="ink.subtle" isTruncated>
                            {owner ? "Owner" : m.role === "admin" ? "Organization manager" : enrolled ? "Member" : "Not enrolled"}
                          </Text>
                        </Box>
                      </HStack>
                      {selecting && selectable.has(m.id) && (
                        <Checkbox size="sm" aria-label={`Select ${account} for direct membership`} isChecked={selected.has(m.id)}
                          isDisabled={busy} onChange={e => {
                            const checked = e.target.checked;
                            setSelected(previous => {
                              const next = new Set(previous);
                              if (checked) next.add(m.id); else next.delete(m.id);
                              return next;
                            });
                          }}>Select</Checkbox>
                      )}
                      {!selecting && actionable && (
                        <HStack spacing={1} flexWrap="wrap">
                          {enrolled && <Button size="xs" variant="outline" isDisabled={busy}
                            aria-label={`Transfer ownership to ${account}`}
                            onClick={() => setAction({ kind: "transfer", memberId: m.id, expectedOwnerId: snapshot.detail.group.created_by })}>Make owner</Button>}
                          <Button size="xs" variant="ghost" color={enrolled ? "state.bad" : "brand.400"} isDisabled={busy}
                            aria-label={`${enrolled ? "Remove" : "Add"} ${account}`}
                            onClick={() => setAction({ kind: enrolled ? "remove" : "add", memberId: m.id, expectedOwnerId: snapshot.detail.group.created_by })}>
                            {enrolled ? "Remove" : "Add"}
                          </Button>
                        </HStack>
                      )}
                    </Flex>
                  );
                })}
                {snapshot.canManage && !selecting && !query.trim() && candidates.length > 0 && (
                  <Button size="xs" variant="ghost" color="brand.400" isDisabled={busy} onClick={() =>
                    setAction({ kind: "add_all", expectedOwnerId: snapshot.detail.group.created_by, memberIds: candidates })}
                  >Add everyone ({candidates.length} left)</Button>
                )}
                {!shown.length && <Text fontSize="sm" color="ink.muted">No matching people.</Text>}
              </>
            )}
            {snapshot && action && (action.kind === "leave" || isBulkEnrollment(action) || target) && (
              <VStack align="stretch" spacing={2} border="1px solid" borderColor="surface.border" borderRadius="md" p={3}>
                {isBulkEnrollment(action)
                  ? <h3 ref={bulkHeading} tabIndex={-1}>Review accounts to add</h3>
                  : <Text fontWeight="semibold" fontSize="sm">{confirmLabel}?</Text>}
                <Text fontSize="sm" overflowWrap="anywhere">
                  {action.kind === "transfer"
                    ? `Make ${targetLabel} the owner of “${groupLabel}”? The previous owner will remain a member. The new owner can manage membership and transfer ownership.`
                    : action.kind === "leave"
                      ? `Leave “${groupLabel}”? You will lose access to its chat, workspaces, and files. A manager will need to add you again.`
                      : isBulkEnrollment(action)
                        ? `Give the following ${action.memberIds.length === 1 ? "account" : `${action.memberIds.length} accounts`} direct membership in “${groupLabel}” and access to its workspaces? This does not send invitations or ask recipients to accept. Existing ownership will not change. Accounts are added one at a time; a failure may leave some added.`
                        : action.kind === "add"
                        ? `Allow ${targetLabel} to access “${groupLabel}” and its workspaces?`
                        : `Remove ${targetLabel} from “${groupLabel}”? Organization managers may retain access independently.`}
                </Text>
                {reviewedIds && (
                  <Box as="ul" aria-label="Accounts to add" pl={5} m={0} fontSize="sm" overflowWrap="anywhere">
                    {snapshot.roster.filter(person => reviewedIds.has(person.id)).map(person =>
                      <li key={person.id}><bdi>{membershipAccountLabel(person)}</bdi></li>)}
                  </Box>
                )}
                <HStack justify="flex-end" flexWrap="wrap">
                  <Button size="sm" ref={confirmRef} variant="ghost" isDisabled={busy} onClick={() => setAction(null)}>Cancel</Button>
                  <Button size="sm" colorScheme={action.kind === "add" || isBulkEnrollment(action) ? "brand" : "red"} isLoading={busy} onClick={() => void submit()}>
                    {confirmLabel}
                  </Button>
                </HStack>
              </VStack>
            )}
          </AlertDialogBody>
          <AlertDialogFooter gap={2}>
            {snapshot?.canLeave && !action && <Button colorScheme="red" variant="ghost" size="sm" isDisabled={busy}
              onClick={() => setAction({ kind: "leave", expectedOwnerId: snapshot.detail.group.created_by })}>Leave group</Button>}
            <Button ref={closeRef} size="sm" colorScheme="brand" isDisabled={busy} onClick={onClose}>Done</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialogOverlay>
    </AlertDialog>
  );
}
