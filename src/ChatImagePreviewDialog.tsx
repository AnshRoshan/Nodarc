import { Box, Button, Flex, Modal, ModalBody, ModalContent, ModalHeader, ModalOverlay, Text } from "@chakra-ui/react";
import { VscArrowLeft } from "react-icons/vsc";
import { useLayoutEffect, useRef, useState } from "react";
import { drawLoadedPreview, type ChatImageReference } from "./chatImagePreview";

export default function ChatImagePreviewDialog({ reference, source, onClose }: {
  reference: ChatImageReference;
  source: HTMLImageElement;
  onClose: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const [available, setAvailable] = useState(true);
  useLayoutEffect(() => {
    if (!canvas.current) return;
    const clear = drawLoadedPreview(canvas.current, source, reference.locator, window.location.origin);
    setAvailable(!!clear);
    return clear ?? undefined;
  }, [source, reference.locator]);

  return (
    <Modal isOpen onClose={onClose} initialFocusRef={back} returnFocusOnClose={false}
      size={{base:"full", md:"xl"}} isCentered scrollBehavior="inside">
      <ModalOverlay />
      <ModalContent minH={{base:"100dvh",md:"auto"}} maxH={{base:"100dvh",md:"90dvh"}}>
        <ModalHeader px={3} py={2}>
          <Flex align="center" gap={3}>
            <Button ref={back} type="button" variant="ghost" minH="44px" flexShrink={0}
              leftIcon={<VscArrowLeft />} onClick={onClose}>Back to chat</Button>
            <Box minW={0}>
              <Text fontSize="sm" isTruncated>{reference.name}</Text>
              <Text fontSize="xs" fontWeight="normal" color="ink.muted">Image preview · still frame</Text>
            </Box>
          </Flex>
        </ModalHeader>
        <ModalBody display="flex" alignItems="center" justifyContent="center" overflowY="auto" px={3} pb={4} bg="surface.sunken">
          <canvas ref={canvas} width={0} height={0} role="img" aria-label={`Still preview of ${reference.name}`}
            hidden={!available} style={{display:available?"block":"none",maxWidth:"100%",maxHeight:"calc(100dvh - 112px)",width:"auto",height:"auto",objectFit:"contain"}} />
          {!available && <Text role="status" color="ink.muted">Image preview unavailable.</Text>}
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}
