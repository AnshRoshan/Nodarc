import {
  Box, Button, Flex, Modal, ModalBody, ModalCloseButton, ModalContent,
  ModalHeader, ModalOverlay, Text,
} from "@chakra-ui/react";
import { useLayoutEffect, useRef, useState } from "react";
import { createChatSearchContext } from "./chatSearchContextClient";
import type { ChatHistoryScope } from "./chatHistoryPagination";
import type { SearchContextView } from "./chatSearchContext";

export type ReplyOriginalReference = { replyId: number; parentId: number };

// This is an explicit lookup of an already-admitted native reply reference,
// not an arbitrary ID search or a live timeline item. Reuse the existing
// bounded read-only context controller, including exact-target validation.
export default function ReplyOriginalDialog({
  scope, reference, admitted, onDenied, onClose,
}: {
  scope: ChatHistoryScope;
  reference: ReplyOriginalReference;
  admitted: (reference: ReplyOriginalReference) => boolean;
  onDenied: () => void;
  onClose: () => void;
}) {
  const { replyId, parentId } = reference;
  const closeButton = useRef<HTMLButtonElement>(null);
  const controller = useRef<ReturnType<typeof createChatSearchContext> | null>(null);
  const [view, setView] = useState<SearchContextView | null>(null);
  const denied = useRef(onDenied);
  denied.current = onDenied;

  useLayoutEffect(() => {
    const original = { replyId, parentId };
    if (!admitted(original) || !scope.isCurrent() || scope.signal.aborted) return;
    const current = createChatSearchContext(scope,
      () => admitted(original) ? [{ id: parentId }] : [],
      state => {
        if (state.status === "closed" || !scope.isCurrent() || !admitted(original)) return;
        if (state.status === "denied") { denied.current(); return; }
        setView(state);
      });
    controller.current = current;
    void current.open(parentId);
    return () => {
      controller.current = null;
      current.dispose();
    };
  }, [scope, replyId, parentId, admitted]);

  return (
    <Modal isOpen onClose={onClose} initialFocusRef={closeButton} size="lg" scrollBehavior="inside">
      <ModalOverlay />
      <ModalContent>
        <ModalHeader>Original message</ModalHeader>
        <ModalCloseButton ref={closeButton} />
        <ModalBody pb={5}>
          {(!view || view.status === "loading") && <Text role="status">Loading original message…</Text>}
          {view?.status === "missing" && <Text role="status">The original message is no longer available.</Text>}
          {view?.status === "error" && <Flex align="center" gap={2} flexWrap="wrap">
            <Text role="status">Could not load the original message.</Text>
            <Button type="button" size="sm" onClick={() => { void controller.current?.open(parentId); }}>Retry</Button>
          </Flex>}
          {view?.status === "ready" && <>
            <Text color="ink.muted" fontSize="sm" mb={2}>
              The original message and up to nine preceding messages. Long text is shortened.
            </Text>
            <Box as="ol" aria-label="Original message and preceding context" p={0} m={0} listStyleType="none">
              {view.rows.map(row => (
                <Box as="li" key={row.id} borderTopWidth="1px" borderColor="surface.border" py={2}>
                  <Text color="ink.muted" fontSize="xs" fontWeight={row.id === parentId ? "bold" : "normal"}>
                    {row.id === parentId ? "Original message · " : ""}{row.author || "Member"}
                  </Text>
                  <Text whiteSpace="pre-wrap" overflowWrap="anywhere">{row.body}{row.shortened ? "…" : ""}</Text>
                </Box>
              ))}
            </Box>
          </>}
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}
