import { Box, Button, Flex, FormControl, FormLabel, Input, Modal, ModalBody,
  ModalCloseButton, ModalContent, ModalHeader, ModalOverlay, Text } from "@chakra-ui/react";
import { type FormEvent, type ReactNode, useRef, useState } from "react";
import type { SearchContextView } from "./chatSearchContext";
import type { ChatSearchView } from "./chatSearchController";

type Props = {
  children?: ReactNode;
  view: ChatSearchView | null;
  context: SearchContextView | null;
  openContext: (id: number) => void;
  closeContext: () => void;
  submit: (query: string) => void;
  older: () => void;
  close: () => void;
};

// Excerpts are plain text snapshots, not messages or Markdown. Never insert a
// result in the live timeline or change read markers to its ID.
export default function ConversationSearch({ children, view, context, openContext, closeContext, submit, older, close }: Props) {
  const [term, setTerm] = useState("");
  const input = useRef<HTMLInputElement>(null);
  return (
    <Modal isOpen onClose={close} initialFocusRef={input} size="lg" scrollBehavior="inside">
      <ModalOverlay />
      <ModalContent>
        <ModalHeader>Search this conversation</ModalHeader>
        <ModalCloseButton />
        <ModalBody pb={5}>
          <Box as="form" onSubmit={(e: FormEvent) => { e.preventDefault(); submit(term); }}>
            <FormControl>
              <FormLabel htmlFor="cx-conversation-search">Words to find</FormLabel>
              <Flex gap={2}>
                <Input id="cx-conversation-search" ref={input} autoComplete="off"
                  value={term} onChange={e => setTerm(e.target.value)} />
                <Button type="submit">Search</Button>
              </Flex>
            </FormControl>
          </Box>
          {children}
          <Text role="status" mt={3} fontSize="sm" color="ink.muted">
            {view?.status === "loading" ? "Searching…" : view?.message ??
              (view?.status === "ready" ? `${view.results.length} matches in the messages searched.` : "")}
          </Text>
          {view && view.results.length > 0 && (
            <Box as="ol" aria-label="Search matches" listStyleType="none" m={0} p={0}>
              {view.results.map(hit => (
                <Box key={hit.id} as="li" borderBottomWidth="1px" borderColor="surface.border" py={2}>
                  <Text fontSize="xs" color="ink.muted">{hit.author || "Member"}</Text>
                  <Text whiteSpace="pre-wrap" overflowWrap="anywhere">
                    {hit.excerpt_before ? "…" : ""}{hit.excerpt}{hit.excerpt_after ? "…" : ""}
                  </Text>
                  <Button size="xs" variant="ghost" type="button" mt={1}
                    aria-expanded={context?.hit === hit.id}
                    aria-controls={context?.hit === hit.id ? `cx-search-context-${hit.id}` : undefined}
                    aria-label={context?.hit === hit.id ? "Close context" : `View context for match #${hit.id}`}
                    onClick={() => context?.hit === hit.id ? closeContext() : openContext(hit.id)}>
                    {context?.hit === hit.id ? "Close context" : "View context"}
                  </Button>
                  {context?.hit === hit.id && (
                    <Box id={`cx-search-context-${hit.id}`} borderWidth="1px" borderColor="surface.border" borderRadius="md" my={2} p={2}>
                      <Text fontSize="sm" fontWeight="medium">Message context</Text>
                      {context.status === "loading" && <Text role="status" fontSize="sm">Loading context…</Text>}
                      {context.status === "missing" && <Text role="status" fontSize="sm">This match is no longer available.</Text>}
                      {context.status === "error" && <Flex align="center" gap={2} flexWrap="wrap">
                        <Text role="status" fontSize="sm">Could not load context.</Text>
                        <Button size="xs" variant="ghost" type="button" onClick={() => openContext(hit.id)}>Retry context</Button>
                      </Flex>}
                      {context.status === "ready" && <>
                        <Text fontSize="xs" color="ink.muted" my={2}>The match and up to nine preceding messages at the time of this lookup. Long text is shortened.</Text>
                        <Box as="ol" listStyleType="none" m={0} p={0} aria-label="Message and preceding context">
                          {context.rows.map(row => <Box as="li" key={row.id} borderTopWidth="1px" py={2}
                            borderColor="surface.border">
                            <Text fontSize="xs" fontWeight={row.id === hit.id ? "bold" : "normal"} color="ink.muted">
                              {row.id === hit.id ? "Matched message · " : ""}{row.author || "Member"}
                            </Text>
                            <Text whiteSpace="pre-wrap" overflowWrap="anywhere" fontSize="sm">{row.body}{row.shortened ? "…" : ""}</Text>
                          </Box>)}
                        </Box>
                      </>}
                    </Box>
                  )}
                </Box>
              ))}
            </Box>
          )}
          {view?.hasMore && <Button size="sm" variant="ghost" mt={2} onClick={older}
            isDisabled={!view.canContinue}>Search older messages</Button>}
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}
