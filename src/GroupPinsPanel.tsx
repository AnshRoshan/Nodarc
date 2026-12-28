import { Box, Button, Center, Flex, HStack, IconButton, Text, Tooltip, VStack } from "@chakra-ui/react";
import { useEffect, useRef } from "react";
import { VscPinned, VscPin } from "react-icons/vsc";
import type { GroupPinControls } from "./useGroupPins";

export function GroupPinsToggle({controls}:{controls:GroupPinControls}) {
  if(!controls.available)return null;
  return (
    <Tooltip label="Pinned messages" openDelay={300}>
      <IconButton size="sm" variant="ghost" color="ink.muted" aria-label="Pinned messages"
        aria-expanded={controls.state.open} icon={<VscPinned />}
        onClick={()=>controls.state.open?controls.close():controls.open()} />
    </Tooltip>
  );
}

export function GroupPinMessageButton({controls,messageId}:{controls:GroupPinControls;messageId:number}) {
  const {snapshot,busy}=controls.state;
  if(!controls.available||!snapshot?.canManage)return null;
  const pinned=snapshot.pins.some(p=>p.messageId===messageId);
  return (
    <IconButton size="xs" variant="ghost" color="ink.subtle" icon={pinned?<VscPinned/>:<VscPin/>}
      aria-label={`${pinned?"Unpin":"Pin"} message ${messageId}`} title={pinned?"Unpin message":"Pin message"}
      isDisabled={busy} onClick={()=>controls.choose(messageId,"message")} />
  );
}

export default function GroupPinsPanel({controls}:{controls:GroupPinControls}) {
  const {open,snapshot,intent,loading,busy,notice}=controls.state;
  const cancel=useRef<HTMLButtonElement>(null);
  useEffect(()=>{if(intent)cancel.current?.focus();},[intent]);
  if(!controls.available||!open)return null;
  return (
    <Box borderBottom="1px solid" borderColor="surface.border" bg="surface.panel" px={3} py={2} flexShrink={0} maxH="45vh" overflowY="auto">
      <Flex justify="space-between" align="center" gap={2} mb={2}>
        <Text fontWeight="semibold" fontSize="sm">Pinned messages{snapshot?` · ${snapshot.pins.length}/${snapshot.limit}`:""}</Text>
        <HStack spacing={1}>
          <Button size="xs" variant="ghost" isDisabled={busy||loading||!!intent} onClick={controls.refresh}>Refresh</Button>
          <Button size="xs" variant="ghost" isDisabled={busy} onClick={controls.close}>Close pins</Button>
        </HStack>
      </Flex>
      {notice&&<Text mb={2} role="status" fontSize="xs">{notice}</Text>}
      {loading&&<Text role="status" fontSize="xs" color="ink.muted">Checking pinned messages…</Text>}
      {!loading&&!snapshot&&!intent&&<Text role="status" color="ink.muted" fontSize="xs">Pinned messages are unavailable.</Text>}
      {intent&&<VStack align="stretch" spacing={2} p={2} border="1px solid" borderColor="surface.border" borderRadius="md">
        <Text fontSize="sm" fontWeight="medium">{intent.pin?"Pin this message?":"Remove this pin?"}</Text>
        <Text fontSize="xs" color="ink.muted">{intent.pin?"Keep a reference to message":"Remove the pinned reference to message"} #{intent.messageId}. This does not copy or delete the original message, notify anyone, or change access.</Text>
        <HStack justify="flex-end"><Button ref={cancel} size="xs" variant="ghost" isDisabled={busy} onClick={controls.cancel}>Cancel</Button>
          <Button size="xs" colorScheme="brand" isLoading={busy} onClick={()=>void controls.confirm()}>{intent.pin?"Pin message":"Remove pin"}</Button></HStack>
      </VStack>}
      {!intent&&snapshot&&(
        snapshot.pins.length===0
          ?<Center py={3}><Text fontSize="xs" color="ink.muted">No pinned messages yet.</Text></Center>
          :<VStack spacing={2} align="stretch">
            {snapshot.pins.map(pin=><Flex key={pin.messageId} gap={2} align="start" p={2} borderRadius="md" bg="surface.hover">
              <Box minW={0} flex={1}>
                <Text fontSize="xs" color="ink.subtle" isTruncated>{pin.author} · #{pin.messageId}</Text>
                <Text fontSize="sm" whiteSpace="pre-wrap" overflowWrap="anywhere">{pin.excerpt}{pin.truncated?"…":""}</Text>
              </Box>
              {snapshot.canManage&&<Button size="xs" variant="ghost" aria-label={`Unpin message ${pin.messageId}`} isDisabled={busy}
                onClick={()=>controls.choose(pin.messageId,"pin")}>Unpin</Button>}
            </Flex>)}
          </VStack>
      )}
    </Box>
  );
}
