import { Box, Button, Flex, FormControl, FormLabel, Select, Text, VStack } from "@chakra-ui/react";
import { useLayoutEffect, useRef, useState } from "react";
import type { Me, OrgData } from "./api";
import { membershipJson, readMembership, type MembershipSnapshot } from "./groupMembershipClient";
import { GroupInvitationVisit, requestGroupInvite, resolvedInvitationInbox, sameInvitationInbox, type GroupInviteScope, type GroupInviteRow, type InviteTarget } from "./groupInviteRequests";

type ManagerProps = {
  scope: Extract<GroupInviteScope, { kind: "manager" }>;
  // Parent supplies its fresh current membership visit; the panel repeats
  // readMembership before each operation, not the parent snapshot as authority.
  snapshot: MembershipSnapshot;
};
type InboxProps = {
  scope: Extract<GroupInviteScope, { kind: "inbox" }>;
  // Reload current org/groups only. Never navigate to an invited group based
  // on an opaque invitation id or group label.
  onAccepted: () => void;
};
type Props = ManagerProps | InboxProps;
type View = GroupInvitationVisit["current"];
type Confirmation = { kind: "issue"; target: InviteTarget; groupName: string } |
  { kind: "decision"; row: GroupInviteRow; action: "accept" | "decline" | "revoke"; label: string };

function managerProof(scope: ManagerProps["scope"], snapshot: MembershipSnapshot) {
  const group = snapshot.detail.group;
  if (!snapshot.canManage || snapshot.actorId !== scope.actorId || group.id !== scope.groupId ||
      group.org_id !== scope.orgId || group.scope !== "group") throw new Error("Invitation manager scope changed");
  const people = snapshot.roster.map(({ id, name, email }) => ({ id, name, email }));
  const eligible = snapshot.roster.filter(m => m.role === "user" && m.id !== snapshot.actorId &&
    !snapshot.detail.member_ids.includes(m.id)).map(({ id, name, email }) => ({ id, name, email }));
  return { kind: "manager" as const, groupName: group.name, ownerId: group.created_by, people, eligible };
}

/** Mount inside the exact current visit only. The inbox contains no group ID
 * or discovery control. No automatic accept, navigation, sending or mail. */
export function GroupInvitationsPanel(props: Props) {
  const scope = props.scope;
  const groupId = scope.kind === "manager" ? scope.groupId : null;
  const snapshot = "snapshot" in props ? props.snapshot : null;
  const stillManager = snapshot?.canManage === true;
  const expectedOwner = snapshot?.detail.group.created_by;
  const expectedGroupName = snapshot?.detail.group.name;
  const parentMembers = snapshot?.detail.member_ids.join(",") ?? "";
  const [view, setView] = useState<View>({ phase: "idle", rows: [] });
  const [selected, setSelected] = useState("");
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const visit = useRef<GroupInvitationVisit | null>(null);
  const acceptedRef = useRef("onAccepted" in props ? props.onAccepted : null);

  useLayoutEffect(() => {
    acceptedRef.current = "onAccepted" in props ? props.onAccepted : null;
  });
  useLayoutEffect(() => {
    let mounted = true;
    function reset() {
      visit.current?.dispose(); visit.current = null;
      setView({ phase: "idle", rows: [] }); setConfirm(null); setSelected("");
    }
    function resume() {
      reset();
      if (document.visibilityState !== "visible" || (scope.kind === "manager" && !stillManager)) return;
      const client: GroupInvitationVisit = new GroupInvitationVisit(scope, async signal => {
        if (scope.kind === "manager") {
          const fresh = await readMembership(scope, signal);
          return managerProof(scope, fresh);
        }
        const identity = await membershipJson<Me>("/api/me", { signal, referrerPolicy: "no-referrer" });
        if (identity.email !== scope.actorEmail || identity.role !== "user") throw new Error("Invitation actor changed");
        const org = await membershipJson<OrgData>("/api/org", { signal, referrerPolicy: "no-referrer" });
        if (!sameInvitationInbox(scope, resolvedInvitationInbox(identity, org))) throw new Error("Invitation organization changed");
        return { kind: "inbox" };
      }, requestGroupInvite, (): boolean => mounted && visit.current === client && document.visibilityState === "visible",
        setView, () => acceptedRef.current?.());
      visit.current = client;
    }
    resume();
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pagehide", reset);
    window.addEventListener("pageshow", resume);
    return () => {
      mounted = false; visit.current?.dispose(); visit.current = null;
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pagehide", reset);
      window.removeEventListener("pageshow", resume);
    };
  }, [scope.kind, scope.actorEmail, scope.actorRole, scope.actorId, scope.orgId, groupId, stillManager, expectedOwner, expectedGroupName, parentMembers]);

  if (scope.kind === "manager" && !stillManager) return null;
  const manager = view.proof?.kind === "manager" ? view.proof : null;
  const ready = view.phase === "ready", busy = view.phase === "busy";
  const candidates = manager?.eligible.filter(p => !view.rows.some(r => "recipient" in r && r.recipient === p.id)) ?? [];
  const person = candidates.find(p => String(p.id) === selected);
  function label(row: GroupInviteRow) {
    if ("group_name" in row) return row.group_name || "Invited group";
    const member = manager?.people.find(p => p.id === row.recipient);
    return member ? `${member.name || member.email} (${member.email})` : "Existing organization account";
  }
  return (
    <Box as="section" aria-label={scope.kind === "manager" ? "Group invitation management" : "Group invitation inbox"} minW={0} borderTop="1px solid" borderColor="surface.border" pt={3}>
      <Flex align="center" justify="space-between" flexWrap="wrap" gap={2} mb={2}>
        <Text fontWeight={650} fontSize="sm">{scope.kind === "manager" ? "Invite existing members" : "Group invitations"}</Text>
        <Button size="xs" variant="outline" isDisabled={busy} onClick={() => {
          setConfirm(null); setSelected(""); void visit.current?.refresh();
        }}>Refresh invitations</Button>
      </Flex>
      <Text fontSize="xs" color="ink.muted" mb={3}>
        {scope.kind === "manager" ? "Invitations let people choose whether to join. Direct member controls are separate. No external invitation is sent." :
          "These private invitations do not grant membership until you explicitly accept. Invitations expire within 72 hours."}
      </Text>
      {manager && !confirm && (
        <Flex flexWrap="wrap" gap={2} align="end" mb={3}>
          <FormControl flex={1} minW="120px">
            <FormLabel fontSize="xs" mb={1}>Existing ordinary account</FormLabel>
            <Select size="sm" value={selected} onChange={e => setSelected(e.target.value)} isDisabled={!ready}>
              <option value="">Choose an account</option>
              {candidates.map(p => <option key={p.id} value={p.id}>{p.name || p.email} ({p.email})</option>)}
            </Select>
          </FormControl>
          <Button size="sm" isDisabled={!ready || !person} onClick={() => person && setConfirm({ kind:"issue", target:person, groupName:manager.groupName })}>Review invitation</Button>
        </Flex>
      )}
      {confirm && (
        <Box border="1px solid" borderColor="surface.border" borderRadius="md" p={3} mb={3}>
          <Text fontWeight={600} fontSize="sm" mb={2}>{confirm.kind === "issue" ? "Confirm invitation" : "Confirm invitation decision"}</Text>
          <Text fontSize="sm" mb={3} overflowWrap="anywhere">
            {confirm.kind === "issue" ?
              `Invite ${confirm.target.name || confirm.target.email} (${confirm.target.email}) to “${confirm.groupName}”? The recipient sees this group's current name only (abbreviated if long). They receive no roster or group content before accepting.` :
              confirm.action === "accept" ? `Accept “${confirm.label}” and join this group as an ordinary member?` :
              confirm.action === "decline" ? `Decline “${confirm.label}” without joining?` :
              `Revoke the pending invitation for ${confirm.label}?`}
          </Text>
          <Flex justify="flex-end" flexWrap="wrap" gap={2}>
            <Button size="sm" variant="ghost" isDisabled={busy} onClick={() => setConfirm(null)}>Cancel</Button>
            <Button size="sm" isDisabled={!ready} onClick={() => {
              const choice = confirm; setConfirm(null); setSelected("");
              if (choice.kind === "issue") void visit.current?.issue(choice.target, choice.groupName, "confirm-group-label-disclosure");
              else void visit.current?.decide(choice.row, choice.action, "confirm-invitation-decision");
            }}>{confirm.kind === "issue" ? "Confirm and invite" : confirm.action === "accept" ? "Confirm accept" : confirm.action === "decline" ? "Confirm decline" : "Confirm revoke"}</Button>
          </Flex>
        </Box>
      )}
      <Box role="status" aria-live="polite" fontSize="xs" color="ink.muted" minH={4}>
        {busy ? "Checking current invitation access…" : view.message ?? (view.phase === "idle" ? "Refresh to view pending invitations." : "")}
      </Box>
      {ready && view.rows.length === 0 && <Text fontSize="xs" color="ink.muted" mt={2}>No pending invitations.</Text>}
      <VStack align="stretch" spacing={0}>
        {view.rows.map(row => (
          <Flex key={row.id} align="center" gap={2} flexWrap="wrap" py={2} borderTop="1px solid" borderColor="surface.border">
            <Box flex={1} minW="120px">
              <Text fontSize="sm" fontWeight={500} overflowWrap="anywhere">{label(row)}</Text>
              <Text fontSize="xs" color="ink.muted">Expires {new Date(row.expires_at * 1000).toLocaleString()}</Text>
            </Box>
            {!confirm && ("group_name" in row ? <>
              <Button size="xs" isDisabled={!ready} onClick={() => setConfirm({kind:"decision",row,action:"accept",label:label(row)})}>Accept</Button>
              <Button size="xs" variant="ghost" isDisabled={!ready} onClick={() => setConfirm({kind:"decision",row,action:"decline",label:label(row)})}>Decline</Button>
            </> : <Button size="xs" variant="ghost" colorScheme="red" isDisabled={!ready} onClick={() => setConfirm({kind:"decision",row,action:"revoke",label:label(row)})}>Revoke</Button>)}
          </Flex>
        ))}
      </VStack>
    </Box>
  );
}
