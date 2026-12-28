import { AlertDialog, AlertDialogBody, AlertDialogContent, AlertDialogFooter, AlertDialogHeader, AlertDialogOverlay,
  Button, Text } from "@chakra-ui/react";
import { useLayoutEffect, useRef, useState } from "react";
import { changeAccountRole, inspectRole, type AccountRole, type RoleChangeReview } from "./accountRoleChange";
import { watchMembershipVisibility } from "./groupMembershipVisibility";

const label = (role: AccountRole) => role === "admin" ? "Organization admin" : "Member";
type Props = { review: RoleChangeReview; onClose(): void; onSaved(): void; onRefresh(): void };

export default function AccountRoleDialog({review,onClose,onSaved,onRefresh}:Props) {
  const cancel=useRef<HTMLButtonElement>(null), live=useRef<AbortController|null>(null), busy=useRef(false);
  const closeRef=useRef(onClose);
  closeRef.current=onClose;
  const [working,setWorking]=useState(false), [locked,setLocked]=useState<"stale"|"uncertain"|null>(null), [status,setStatus]=useState("");
  useLayoutEffect(()=>{
    const stop=watchMembershipVisibility(document,window,controller=>{live.current=controller},
      ()=>{live.current=null;closeRef.current()});
    return ()=>{stop();live.current=null};
  },[]);
  const dismiss=()=>{
    if (busy.current) return;
    live.current?.abort();
    if (locked) onRefresh();
    onClose();
  };
  async function act() {
    const controller=live.current;
    if (!controller || controller.signal.aborted || busy.current) return;
    busy.current=true;setWorking(true);
    const current=()=>live.current===controller&&!controller.signal.aborted;
    try {
      if (locked) {
        const inspected=await inspectRole(review,controller.signal);
        if (!current()) return;
        const note = locked === "uncertain" ? "This does not confirm the earlier request." : "No change request was sent.";
        setStatus(inspected.kind==="current" ?
          `Current role: ${label(inspected.role)}. ${note} Close and review the account before changing it again.`
          : "Current role cannot be verified. Close and refresh the account list.");
        return;
      }
      setStatus("");
      const result=await changeAccountRole(review,true,controller.signal);
      if (!current()) return;
      if (result.kind==="saved") { onSaved();onClose();return; }
      if (result.kind==="unavailable") {
        setStatus("Could not check current access. No change request was sent. Try again.");
        return;
      }
      setLocked(result.kind);
      setStatus(result.kind==="stale" ? "The reviewed account or access changed. No change request was sent. Refresh the current role."
        : "Role change was not confirmed. Refresh the current role before trying another change.");
    } finally {
      busy.current=false;
      if (current()) setWorking(false);
    }
  }
  return <AlertDialog isOpen leastDestructiveRef={cancel} onClose={dismiss} closeOnEsc={!working} closeOnOverlayClick={!working} isCentered>
    <AlertDialogOverlay bg="blackAlpha.600">
      <AlertDialogContent bg="surface.panel" mx={4} border="1px solid" borderColor="surface.border">
        <AlertDialogHeader fontSize="md">Review account role change</AlertDialogHeader>
        <AlertDialogBody>
          <Text fontSize="sm" fontWeight="semibold" overflowWrap="anywhere">
            {review.target.name && review.target.name!==review.target.email ? <><bdi>{review.target.name}</bdi> (<bdi>{review.target.email}</bdi>)</> : <bdi>{review.target.email}</bdi>}
          </Text>
          <Text fontSize="sm" mt={1} overflowWrap="anywhere">Organization: {review.target.org_id === null ? "Not assigned" : <bdi>{review.target.org_name ?? "Name unavailable"}</bdi>}</Text>
          <Text fontSize="sm" mt={2}>{label(review.target.role)} → {label(review.next)}</Text>
          <Text fontSize="sm" mt={2}>
            {review.next==="admin" ? (review.target.org_id!==null
              ? "The account will be able to manage this organization’s users and access all its groups."
              : "This role enables organization administration when the account has an assigned organization.")
              : "The account will lose organization-admin privileges. Ordinary group access still follows its membership."}
          </Text>
          <Text fontSize="sm" mt={2}>All of this account’s current sessions will be revoked if the change succeeds.</Text>
          <Text role="status" fontSize="sm" color="ink.muted" mt={2}>{working?"Checking current access…":status}</Text>
        </AlertDialogBody>
        <AlertDialogFooter gap={2}>
          <Button ref={cancel} size="sm" variant="ghost" isDisabled={working} onClick={dismiss}>{locked?"Close":"Cancel"}</Button>
          <Button size="sm" colorScheme="brand" isLoading={working} onClick={()=>void act()}>{locked?"Refresh current role":"Change role"}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialogOverlay>
  </AlertDialog>;
}
