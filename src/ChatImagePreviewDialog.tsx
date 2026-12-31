import { Box, Button, Flex, Modal, ModalBody, ModalContent, ModalHeader, ModalOverlay, Text } from "@chakra-ui/react";
import { VscArrowLeft } from "react-icons/vsc";
import { useLayoutEffect, useRef, useState } from "react";
import { drawLoadedPreview, type ChatImageReference } from "./chatImagePreview";

// Chakra initially mounts only a portal placeholder, then its actual
// children. Own the canvas lifecycle here inside that portal, so the
// layout effect always runs after this canvas's ref has attached.
function LoadedPreviewCanvas({ reference, source }: {
  reference: ChatImageReference;
  source: HTMLImageElement;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  useLayoutEffect(() => {
    const node = canvas.current;
    if (!node) { setStatus("unavailable"); return; }
    const clear = drawLoadedPreview(node, source, reference.locator, window.location.origin);
    setStatus(clear ? "ready" : "unavailable");
    return clear ?? undefined;
  }, [source, reference.locator]);

  // The drawing lifecycle alone sets intrinsic width/height and clears
  // them on disposal. React updates must not reset the bitmap dimensions.
  return <>
    <canvas ref={canvas} role="img" aria-label={`Still preview of ${reference.name}`}
      hidden={status!=="ready"} style={{display:status==="ready"?"block":"none",maxWidth:"100%",maxHeight:"calc(100dvh - 112px)",width:"auto",height:"auto",objectFit:"contain"}} />
    {status==="loading" && <Text role="status" color="ink.muted">Preparing image preview…</Text>}
    {status==="unavailable" && <Text role="status" color="ink.muted">Image preview unavailable.</Text>}
  </>;
}

export default function ChatImagePreviewDialog({ reference, source, onClose }: {
  reference: ChatImageReference;
  source: HTMLImageElement;
  onClose: () => void;
}) {
  const back = useRef<HTMLButtonElement>(null);
  // Present the preview at its full geometry immediately, including the
  // Back target; scaling the portal temporarily shrinks the touch area.
  return (
    <Modal isOpen onClose={onClose} initialFocusRef={back} returnFocusOnClose={false}
      size={{base:"full", md:"xl"}} motionPreset="none" isCentered scrollBehavior="inside">
      <ModalOverlay />
      {/* Theme dialogs have horizontal margins even at Chakra's full size.
          Remove only the compact preview's margins for true full-bleed. */}
      <ModalContent mx={{base:0,md:4}} minH={{base:"100dvh",md:"auto"}} maxH={{base:"100dvh",md:"90dvh"}}>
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
          <LoadedPreviewCanvas reference={reference} source={source} />
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}
