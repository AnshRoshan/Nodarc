import { AlertDialog, AlertDialogBody, AlertDialogContent, AlertDialogFooter, AlertDialogHeader,
  AlertDialogOverlay, Button, FormControl, FormLabel, Input, Text } from "@chakra-ui/react";
import { useLayoutEffect, useRef, useState } from "react";
import * as api from "./api";
import { confirmedProject, createProjectForVisit, sameProjectActor, sameProjectScope, type ProjectCreationScope } from "./projectCreationClient";
import { watchMembershipVisibility } from "./groupMembershipVisibility";
import { dialogEnterAction } from "./dialogAction";

type Props = { scope: ProjectCreationScope; close(): void; refresh(): Promise<api.OrgData | null>;
  select(id: number): void };

export default function NewProjectDialog({ scope, close, refresh, select }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const busy = useRef(false);
  const ack = useRef<api.Workspace | null>(null);
  const closeRef = useRef(close);
  closeRef.current = close;
  const [name, setName] = useState("");
  const [status, setStatus] = useState("");
  const [locked, setLocked] = useState(false);
  const [working, setWorking] = useState(false);
  const dismiss = () => { active.current?.abort(); close(); };
  useLayoutEffect(() => {
    const stop = watchMembershipVisibility(document, window, controller => { active.current = controller; },
      () => { active.current = null; closeRef.current(); });
    return () => { stop(); active.current = null; };
  }, []);

  const inspect = async (signal: AbortSignal) => {
    const current = () => active.current?.signal === signal && !signal.aborted;
    let data: api.OrgData | null = null;
    try {
      const identity = await api.getMe(signal);
      if (!current()) return;
      if (!sameProjectActor(scope, identity)) {
        setStatus("Could not confirm the current account. Close and review your current projects.");
        return;
      }
      data = await refresh();
      if (!current()) return;
      if (!sameProjectActor(scope, await api.getMe(signal)) || !current()) data = null;
    } catch { /* No authoritative result; stay in read-only recovery. */ }
    if (!current()) return;
    if (!sameProjectScope(scope, data)) {
      setStatus("Could not confirm the current account or group. Refresh again before creating another project.");
    } else if (ack.current && confirmedProject(scope, ack.current, data)) {
      select(ack.current.id); dismiss();
    } else if (ack.current) {
      setStatus("Project creation was confirmed, but the current list did not confirm that exact project. No new request was sent.");
    } else {
      setStatus("Project list refreshed. Close this dialog to check your projects before creating another. No new request was sent.");
    }
  };

  async function submit() {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || busy.current || (!locked && !name.trim())) return;
    busy.current = true; setWorking(true);
    try {
      if (locked) { await inspect(signal); return; }
      setStatus("");
      const result = await createProjectForVisit(scope, name.trim(), signal,
        { me: api.getMe, org: api.getOrg }, api.createWsInGroup);
      if (signal.aborted || active.current?.signal !== signal) return;
      if (result.kind === "stale") { setLocked(true); setStatus("The account or group changed. No creation request was sent. Close and review the current group."); return; }
      if (result.kind === "unavailable") {
        setStatus("Could not check current group access. No creation request was sent. Try again."); return;
      }
      setLocked(true);
      if (result.kind === "unknown") {
        setStatus("Creation could not be confirmed. The project may already exist. Refresh the list before creating another."); return;
      }
      if (result.kind === "ack") { ack.current = result.workspace; await inspect(signal); }
    } finally {
      busy.current = false;
      if (!signal.aborted && active.current?.signal === signal) setWorking(false);
    }
  }

  const audience = scope.group.scope === "org" ? "All members of this organization can access projects in this group." :
    scope.group.scope === "personal" ? "Personal groups are private from other regular organization members." :
      "Enrolled members can access projects in this group.";
  return <AlertDialog isOpen leastDestructiveRef={input} onClose={dismiss} isCentered>
    <AlertDialogOverlay bg="blackAlpha.600">
      <AlertDialogContent bg="surface.panel" mx={4} border="1px solid" borderColor="surface.border">
        <AlertDialogHeader fontSize="md">New project</AlertDialogHeader>
        <AlertDialogBody>
          <Text fontSize="sm" fontWeight="semibold" mb={1} overflowWrap="anywhere">Group: <bdi>{scope.group.name}</bdi></Text>
          <Text fontSize="xs" color="ink.muted" mb={3}>{audience} Organization administrators and the instance owner may also have access.</Text>
          <FormControl><FormLabel>Name</FormLabel>
            <Input ref={input} placeholder="e.g. Quarterly plan" value={name} isDisabled={locked || working}
              onChange={e => setName(e.target.value)}
              onKeyDown={e => {
                const action = dialogEnterAction(e.nativeEvent);
                if (action === "ignore") return;
                e.preventDefault(); if (action === "submit") void submit();
              }} />
          </FormControl>
          <Text role="status" fontSize="sm" mt={2}>
            {working && !locked ? "Checking your request. Closing cannot undo a project already created." : status}
          </Text>
        </AlertDialogBody>
        <AlertDialogFooter>
          <Button size="sm" variant="ghost" mr={2} onClick={dismiss}>{locked || working ? "Close" : "Cancel"}</Button>
          <Button size="sm" colorScheme="brand" isLoading={working} isDisabled={working || (!locked && !name.trim())}
            onClick={() => void submit()}>{locked ? "Refresh project list" : "Create"}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialogOverlay>
  </AlertDialog>;
}
