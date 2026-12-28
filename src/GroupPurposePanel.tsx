import { Box, Button, Flex, FormControl, FormLabel, Input, Text } from "@chakra-ui/react";
import { useLayoutEffect, useRef, useState } from "react";
import { watchMembershipVisibility } from "./groupMembershipVisibility";
import {
  GROUP_PURPOSE_MAX_BYTES, GroupPurpose, GroupPurposeScope,
  GroupPurposeConflict, GroupPurposeUnconfirmed,
  readGroupPurpose, saveGroupPurpose, validGroupPurpose,
} from "./groupPurposeClient";

export default function GroupPurposePanel({ scope, onSavingChange }: {
  scope: GroupPurposeScope;
  onSavingChange: (saving: boolean) => void;
}) {
  const live = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const [purpose, setPurpose] = useState<GroupPurpose | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState("");
  const [readNotice, setReadNotice] = useState("");
  const current = (controller: AbortController) => live.current === controller && !controller.signal.aborted;

  async function load(controller: AbortController) {
    if (!current(controller)) return;
    setPurpose(null); setEditing(false); setDraft(""); setLoading(true); setReadNotice("");
    try {
      const value = await readGroupPurpose(scope, controller.signal);
      if (current(controller)) setPurpose(value);
    } catch {
      if (current(controller)) setReadNotice("Group purpose is unavailable. Refresh to check again.");
    } finally {
      if (current(controller)) setLoading(false);
    }
  }

  useLayoutEffect(() => {
    let interrupted = false;
    const stop = watchMembershipVisibility(document, window, controller => {
      live.current = controller;
      if (interrupted) setNotice("A purpose change may have completed. Review the current value.");
      interrupted = false;
      void load(controller);
    }, () => {
      interrupted = locked.current;
      live.current = null; locked.current = false;
      setPurpose(null); setDraft(""); setEditing(false); setBusy(false); onSavingChange(false); setNotice(""); setReadNotice("");
    });
    return () => { stop(); live.current = null; locked.current = false; onSavingChange(false); };
  }, [scope.groupId, scope.orgId, scope.actorEmail, scope.actorRole, scope.groupScope]);

  const value = draft.trim();
  const bytes = new TextEncoder().encode(value).length;
  const canSave = !!purpose?.can_manage && validGroupPurpose(value) && value !== purpose.purpose;
  useLayoutEffect(() => { if (editing) inputRef.current?.focus(); }, [editing]);

  async function submit() {
    const controller = live.current;
    if (!controller || !current(controller) || locked.current || !editing || !purpose || !canSave) return;
    locked.current = true; setBusy(true); onSavingChange(true); setNotice(""); setReadNotice("");
    try {
      const saved = await saveGroupPurpose(scope, purpose, value, controller.signal);
      if (!current(controller)) return;
      setPurpose(saved); setEditing(false); setDraft("");
      setNotice(saved.purpose ? "Purpose saved." : "Purpose cleared.");
    } catch (error) {
      if (!current(controller)) return;
      setNotice(error instanceof GroupPurposeConflict || error instanceof GroupPurposeUnconfirmed
        ? error.message : "Purpose could not be verified. Review the current value before saving.");
      await load(controller);
    } finally {
      if (current(controller)) { locked.current = false; setBusy(false); onSavingChange(false); }
    }
  }

  return <Box border="1px solid" borderColor="surface.border" borderRadius="md" p={3} mb={3}>
    <Flex align="center" justify="space-between" gap={2} mb={2}>
      <Text fontWeight="semibold" fontSize="sm">Group purpose</Text>
      <Button size="xs" variant="ghost" isDisabled={loading || busy || editing}
        onClick={() => { if (live.current && !locked.current) void load(live.current); }}>Refresh purpose</Button>
    </Flex>
    {notice && <Text role="status" fontSize="xs" mb={1}>{notice}</Text>}
    {readNotice && <Text role="status" fontSize="xs" color="ink.muted">{readNotice}</Text>}
    {loading && <Text role="status" fontSize="xs" color="ink.muted">Checking current purpose…</Text>}
    {purpose && <>
      <Text fontSize="sm" overflowWrap="anywhere" whiteSpace="pre-wrap">{purpose.purpose || "No purpose set."}</Text>
      {purpose.can_manage && !editing &&
        <Button ref={editRef} size="xs" mt={2} variant="outline" isDisabled={busy}
          onClick={() => { setDraft(purpose.purpose); setNotice(""); setEditing(true); }}>Edit purpose</Button>}
      {purpose.can_manage && editing && <>
        <FormControl mt={2}>
          <FormLabel fontSize="xs" mb={1}>Purpose shared with people who can access this group</FormLabel>
          <Input ref={inputRef} size="sm" value={draft} isDisabled={busy}
            maxLength={GROUP_PURPOSE_MAX_BYTES}
            onChange={event => setDraft(event.target.value)} />
        </FormControl>
        <Text fontSize="xs" color="ink.muted">{bytes} / {GROUP_PURPOSE_MAX_BYTES} UTF-8 bytes. Leave empty to clear.</Text>
        <Flex justify="flex-end" gap={2} mt={2} flexWrap="wrap">
          <Button size="xs" variant="ghost" isDisabled={busy} onClick={() => {
            setEditing(false); setDraft(""); requestAnimationFrame(() => editRef.current?.focus());
          }}>Cancel purpose edit</Button>
          <Button size="xs" colorScheme="brand" isLoading={busy} isDisabled={!canSave || busy}
            onClick={() => void submit()}>{value ? "Save purpose" : "Clear purpose"}</Button>
        </Flex>
      </>}
    </>}
  </Box>;
}
