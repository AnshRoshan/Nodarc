import { AlertDialog, AlertDialogBody, AlertDialogContent, AlertDialogFooter, AlertDialogHeader,
  AlertDialogOverlay, Button, FormControl, FormLabel, Input, Radio, Stack, Text } from "@chakra-ui/react";
import { useLayoutEffect, useRef, useState } from "react";
import * as api from "./api";
import { createForVisit, inspectCreatedGroup, type CreationKind, type CreationScope } from "./groupCreationClient";
import { watchMembershipVisibility } from "./groupMembershipVisibility";
import { dialogEnterAction } from "./dialogAction";

type Props = { scope: CreationScope; close(): void; refresh(): Promise<api.OrgData | null>;
  select(id: number, fresh: api.OrgData): void };
export default function NewGroupDialog({ scope, close, refresh, select }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const busy = useRef(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<CreationKind>("group");
  const [status, setStatus] = useState("");
  const [locked, setLocked] = useState(false);
  const [scopeLost, setScopeLost] = useState(false);
  const [working, setWorking] = useState(false);
  const ack = useRef<api.Group | null>(null);
  const dismiss = () => { active.current?.abort(); close(); };
  const closeRef = useRef(close);
  closeRef.current = close;
  useLayoutEffect(() => {
    const stop = watchMembershipVisibility(document, window, v => { active.current = v; },
      () => { active.current = null; closeRef.current(); });
    return () => { stop(); active.current = null; };
  }, []);

  const inspect = async (signal: AbortSignal) => {
    const result = await inspectCreatedGroup(scope, ack.current, signal, api.getMe, refresh);
    if (signal.aborted || active.current?.signal !== signal) return;
    if (result.kind === "confirmed") {
      select(result.group.id, result.org); dismiss();
    } else if (result.kind === "missing") {
      setStatus("The server confirmed creation, but the current list could not confirm that exact group. No new request was sent.");
    } else if (result.kind === "refreshed") {
      setStatus("Group list refreshed. Close this dialog to check your groups. No new creation request was sent.");
    } else if (result.kind === "stale") {
      // A departed actor cannot revive this reviewed acknowledgement, even
      // if the same account later returns while the parent has not remounted.
      ack.current = null;
      setScopeLost(true);
      setStatus("The current account or organization changed. No group was opened. Close and review your current groups.");
    } else {
      setStatus("The current group list could not be confirmed. Refresh it again before creating another group.");
    }
  };

  async function submit() {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || busy.current || scopeLost || (!locked && !name.trim())) return;
    busy.current = true; setWorking(true);
    try {
      if (locked) { await inspect(signal); return; }
      setStatus("");
      const result = await createForVisit(scope, name.trim(), kind, signal,
        { me: api.getMe, org: api.getOrg }, api.createGroup);
      if (signal.aborted || active.current?.signal !== signal) return;
      if (result.kind === "stale") { dismiss(); return; }
      if (result.kind === "unavailable") {
        setStatus("Could not check your access. No group was created. Try again."); return;
      }
      setLocked(true);
      if (result.kind === "unknown") {
        setStatus("Creation could not be confirmed. The group may already exist. Refresh the list before creating another.");
        return;
      }
      if (result.kind === "ack") { ack.current = result.group; await inspect(signal); }
    } finally {
      busy.current = false;
      if (!signal.aborted && active.current?.signal === signal) setWorking(false);
    }
  }
  return <AlertDialog isOpen leastDestructiveRef={input} onClose={dismiss} isCentered>
    <AlertDialogOverlay bg="blackAlpha.600"><AlertDialogContent bg="surface.panel" mx={4}
      border="1px solid" borderColor="surface.border">
      <AlertDialogHeader fontSize="md">New group</AlertDialogHeader>
      <AlertDialogBody>
        <FormControl mb={3}><FormLabel htmlFor="cortex-group-name">Name</FormLabel>
          <Input id="cortex-group-name" ref={input} placeholder="e.g. Design team" value={name}
            isDisabled={locked || working} onChange={e => setName(e.target.value)}
            onKeyDown={e => {
              const action = dialogEnterAction(e.nativeEvent);
              if (action === "ignore") return;
              e.preventDefault(); if (action === "submit") void submit();
            }} />
        </FormControl>
        <fieldset disabled={locked || working} style={{ minWidth: 0 }}>
          <legend>Who can see it?</legend>
          <Stack spacing={2} mt={2}>
            <Radio name="cortex-create-visibility" isChecked={kind === "group"} onChange={() => setKind("group")}>Group: members of this group.</Radio>
            <Radio name="cortex-create-visibility" isChecked={kind === "personal"} onChange={() => setKind("personal")}>Personal: hidden from other regular members.</Radio>
          </Stack>
          <Text fontSize="sm" color="ink.muted" mt={2}>Organization administrators and the instance owner can access either type.</Text>
        </fieldset>
        <Text role="status" fontSize="sm" mt={2}>{working && !locked ? "Checking the request. Closing cannot undo a group already created." : status}</Text>
      </AlertDialogBody>
      <AlertDialogFooter>
        <Button size="sm" variant="ghost" mr={2} onClick={dismiss}>{locked || working ? "Close" : "Cancel"}</Button>
        {!scopeLost && <Button size="sm" colorScheme="brand" isLoading={working} isDisabled={working || (!locked && !name.trim())}
          onClick={() => void submit()}>{locked ? "Refresh group list" : "Create"}</Button>}
      </AlertDialogFooter>
    </AlertDialogContent></AlertDialogOverlay>
  </AlertDialog>;
}
