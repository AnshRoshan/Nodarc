import {
  AlertDialog, AlertDialogBody, AlertDialogContent, AlertDialogFooter,
  AlertDialogHeader, AlertDialogOverlay, Button, FormControl, FormLabel,
  HStack, Select, Spinner, Stack, Text,
} from "@chakra-ui/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Member } from "./api";
import {
  handoffWorkspaceOwner, readWorkspaceOwner, WorkspaceOwnerUnconfirmed,
  type WorkspaceOwnerReview, type WorkspaceOwnerScope,
} from "./workspaceOwnerClient";

type Props = {
  scope: WorkspaceOwnerScope;
  onClose: () => void;
  // Refresh navigation using the current organization, not a mutation response.
  onRefresh: () => void;
};
const label = (m: Member) => `${m.name || m.email} (${m.email})`;

export default function WorkspaceOwnerDialog({ scope, onClose, onRefresh }: Props) {
  const done = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const live = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const refreshParent = useRef(onRefresh);
  refreshParent.current = onRefresh;
  const [visit, setVisit] = useState(0);
  const [review, setReview] = useState<WorkspaceOwnerReview | null>(null);
  const [targetId, setTargetId] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  // A failed follow-up read does not change what is known about the write.
  const [loadNotice, setLoadNotice] = useState("");
  const target = review?.candidates.find(m => String(m.id) === targetId);

  function isCurrent(controller: AbortController) {
    return live.current === controller && !controller.signal.aborted &&
      document.visibilityState === "visible";
  }
  async function reload(controller: AbortController) {
    if (!isCurrent(controller)) return;
    setLoading(true); setReview(null); setTargetId(""); setConfirm(false); setLoadNotice("");
    try {
      const fresh = await readWorkspaceOwner(scope, controller.signal);
      if (isCurrent(controller)) setReview(fresh);
    } catch {
      if (isCurrent(controller)) setLoadNotice("Workspace access or ownership could not be verified. Refresh and try again.");
    } finally {
      if (isCurrent(controller)) setLoading(false);
    }
  }

  // A different dialog scope is keyed by its parent. A hidden/bfcached page
  // cannot retain a reviewed target, people list or pending confirmation.
  useLayoutEffect(() => {
    let away = false, interrupted = false, generation = 0;
    const suspend = () => {
      if (!live.current) return;
      interrupted = locked.current;
      live.current.abort(); live.current = null; locked.current = false;
      setReview(null); setConfirm(false); setTargetId(""); setNotice(""); setLoadNotice("");
      setBusy(false); setVisit(0);
    };
    const reconcile = () => {
      if (away || document.visibilityState !== "visible") { suspend(); return; }
      if (live.current) return;
      const controller = new AbortController();
      live.current = controller; setVisit(++generation);
      if (interrupted) {
        setNotice("A change may have completed while you were away. Review the current owner.");
        refreshParent.current();
      }
      interrupted = false;
      void reload(controller);
    };
    const hide = () => { away = true; reconcile(); };
    const show = () => { away = false; reconcile(); };
    reconcile();
    document.addEventListener("visibilitychange", reconcile);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    return () => {
      live.current?.abort(); live.current = null;
      document.removeEventListener("visibilitychange", reconcile);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    };
  }, [scope.orgId, scope.groupId, scope.workspaceId, scope.actorId, scope.actorEmail, scope.actorRole]);
  useEffect(() => { if (confirm) cancel.current?.focus(); }, [confirm]);
  async function transfer() {
    const controller = live.current;
    if (!controller || !isCurrent(controller) || !review || !target || !confirm || locked.current) return;
    locked.current = true; setBusy(true); setNotice("");
    try {
      await handoffWorkspaceOwner(scope, review, target, true, controller.signal);
      if (!isCurrent(controller)) return;
      setNotice("Workspace ownership transferred.");
    } catch (error) {
      if (!isCurrent(controller)) return;
      setNotice(error instanceof WorkspaceOwnerUnconfirmed ? error.message :
        "Ownership or eligible members changed. Review the current workspace and confirm again.");
    }
    if (isCurrent(controller)) {
      refreshParent.current();
      await reload(controller);
      if (isCurrent(controller)) { locked.current = false; setBusy(false); }
    }
  }
  if (!visit) return null;
  return (
    <AlertDialog key={visit} isOpen leastDestructiveRef={done}
      onClose={() => { if (!locked.current) onClose(); }} closeOnEsc={!busy} closeOnOverlayClick={!busy} isCentered>
      <AlertDialogOverlay bg="blackAlpha.600">
        <AlertDialogContent bg="surface.panel" border="1px solid" borderColor="surface.border" mx={4}>
          <AlertDialogHeader fontSize="md">Transfer workspace ownership</AlertDialogHeader>
          <AlertDialogBody maxH="60dvh" overflowY="auto">
            <Stack spacing={3}>
              {notice && <Text role="status" fontSize="sm">{notice}</Text>}
              {loadNotice && <Text role="status" fontSize="sm">{loadNotice}</Text>}
              {loading && <HStack role="status"><Spinner size="sm" /><Text fontSize="sm">Checking current workspace access…</Text></HStack>}
              {!review && !loading && <Button size="sm" variant="outline" isDisabled={busy}
                onClick={() => { if (live.current) void reload(live.current); }}>Refresh workspace</Button>}
              {review && <>
                <Text fontSize="sm" overflowWrap="anywhere"><bdi>{review.group.name}</bdi> / <bdi>{review.workspace.name}</bdi></Text>
                <Text fontSize="sm" overflowWrap="anywhere">Current owner: {review.owner ? label(review.owner) : `Account #${review.workspace.created_by}`}</Text>
                <Text fontSize="xs" color="ink.muted">This changes management of this workspace only. Group ownership, membership, file access and content do not change.</Text>
                {!review.canManage && <Text fontSize="sm">You no longer manage this workspace.</Text>}
                {review.canManage && !review.candidates.length && <Text fontSize="sm">There are no other eligible members with existing access.</Text>}
                {review.canManage && !!review.candidates.length && !confirm && <>
                  <FormControl>
                    <FormLabel fontSize="sm">New workspace owner</FormLabel>
                    <Select value={targetId} onChange={e => setTargetId(e.target.value)} isDisabled={busy}>
                      <option value="">Choose a member</option>
                      {review.candidates.map(m => <option key={m.id} value={m.id}>{label(m)}</option>)}
                    </Select>
                  </FormControl>
                  <Button size="sm" isDisabled={!target || busy} onClick={() => setConfirm(true)}>Review transfer</Button>
                </>}
                {confirm && target && <>
                  <Text fontSize="sm" fontWeight="semibold" overflowWrap="anywhere">Make {label(target)} the owner of “{review.workspace.name}”?</Text>
                  <Text fontSize="sm">They will be able to manage this workspace. Your own management rights may change.</Text>
                  <HStack justify="flex-end" wrap="wrap">
                    <Button ref={cancel} size="sm" variant="ghost" isDisabled={busy} onClick={() => setConfirm(false)}>Cancel</Button>
                    <Button size="sm" colorScheme="brand" isLoading={busy} onClick={() => void transfer()}>Transfer ownership</Button>
                  </HStack>
                </>}
              </>}
            </Stack>
          </AlertDialogBody>
          <AlertDialogFooter><Button ref={done} size="sm" isDisabled={busy} onClick={onClose}>Done</Button></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialogOverlay>
    </AlertDialog>
  );
}
