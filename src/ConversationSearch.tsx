import { Box, Button, Flex, FormControl, FormLabel, Input, Modal, ModalBody,
  ModalCloseButton, ModalContent, ModalHeader, ModalOverlay, Select, Text } from "@chakra-ui/react";
import { type FormEvent, type ReactNode, useRef, useState } from "react";
import type { SearchContextView } from "./chatSearchContext";
import type { ChatSearchView } from "./chatSearchController";
import { EMPTY_MATCH_FILTERS, fetchedSenderLabels, filterFetchedMatches, searchAuthorLabel,
  searchTimestamp, type FetchedMatchFilters } from "./chatSearchFilters";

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
  const [filterOpen, setFilterOpen] = useState(false);
  const [filters, setFilters] = useState<FetchedMatchFilters>(EMPTY_MATCH_FILTERS);
  const hits = view?.results ?? [];
  const filtered = filterFetchedMatches(hits, filters);
  const labels = fetchedSenderLabels(hits);
  const activeFilters = Boolean(filters.sender || filters.from || filters.through);
  const hasSearch = view?.query != null;
  function updateFilters(next: FetchedMatchFilters) {
    if (context?.hit != null && !filterFetchedMatches(hits, next).results.some(hit => hit.id === context.hit))
      closeContext();
    setFilters(next);
  }
  function runSearch(e: FormEvent) {
    e.preventDefault();
    setFilters(EMPTY_MATCH_FILTERS);
    closeContext();
    submit(term);
  }
  return (
    <Modal isOpen onClose={close} initialFocusRef={input} size="lg" scrollBehavior="inside">
      <ModalOverlay />
      <ModalContent>
        <ModalHeader>Search this conversation</ModalHeader>
        <ModalCloseButton />
        <ModalBody pb={5}>
          <Box as="form" onSubmit={runSearch}>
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
          {hasSearch && <Box mt={3}>
            <Button type="button" size="sm" variant="link" aria-expanded={filterOpen}
              aria-controls={filterOpen ? "cx-search-fetched-filters" : undefined}
              onClick={() => setFilterOpen(open => !open)}>
              Filter fetched matches{activeFilters ? " (active)" : ""}
            </Button>
            {filterOpen && <Box id="cx-search-fetched-filters" mt={2}>
              <Text fontSize="xs" color="ink.muted" mb={2}>
                Filters apply only to fetched matches; dates use your local time. Senders with the same display name are grouped.
              </Text>
              <FormControl>
                <FormLabel htmlFor="cx-search-sender" fontSize="sm" mb={1}>Sender label</FormLabel>
                <Select id="cx-search-sender" value={filters.sender}
                  onChange={e => updateFilters({ ...filters, sender: e.target.value })}>
                  <option value="">Any sender</option>
                  {filters.sender && !labels.includes(filters.sender) &&
                    <option value={filters.sender}>{filters.sender} (not in fetched matches)</option>}
                  {labels.map(label => <option key={label} value={label}>{label}</option>)}
                </Select>
              </FormControl>
              <Flex gap={2} direction={{ base: "column", sm: "row" }} mt={2}>
                <FormControl minW={0} isInvalid={Boolean(filtered.error)}>
                  <FormLabel htmlFor="cx-search-from" fontSize="sm" mb={1}>From date</FormLabel>
                  <Input id="cx-search-from" type="date" value={filters.from}
                    onChange={e => updateFilters({ ...filters, from: e.target.value })} />
                </FormControl>
                <FormControl minW={0} isInvalid={Boolean(filtered.error)}>
                  <FormLabel htmlFor="cx-search-through" fontSize="sm" mb={1}>Through date</FormLabel>
                  <Input id="cx-search-through" type="date" value={filters.through}
                    onChange={e => updateFilters({ ...filters, through: e.target.value })} />
                </FormControl>
              </Flex>
              {activeFilters && <Button type="button" size="sm" variant="ghost" mt={1}
                onClick={() => updateFilters(EMPTY_MATCH_FILTERS)}>Clear filters</Button>}
            </Box>}
          </Box>}
          <Box role="status" mt={3} fontSize="sm" color="ink.muted">
            {view?.status === "loading" ? <Text>Searching…</Text> : view?.message && <Text>{view.message}</Text>}
            {view && hasSearch && <Text>{filtered.results.length} of {hits.length} fetched {hits.length === 1 ? "match" : "matches"} · {view.searchedMessages} {view.searchedMessages === 1 ? "message" : "messages"} searched.{view.hasMore && hits.length > 0 ? " Older messages may still contain matches." : ""}</Text>}
            {filtered.error && <Text color="state.bad">{filtered.error}</Text>}
            {!filtered.error && activeFilters && hits.length > 0 && filtered.results.length === 0 &&
              <Text>No fetched matches fit these filters.</Text>}
          </Box>
          {filtered.results.length > 0 && (
            <Box as="ol" aria-label="Search matches" listStyleType="none" m={0} p={0}>
              {filtered.results.map(hit => {
                const timestamp = searchTimestamp(hit.created_at);
                return <Box key={hit.id} as="li" borderBottomWidth="1px" borderColor="surface.border" py={2}>
                  <Flex justify="space-between" gap={2} flexWrap="wrap" fontSize="xs" color="ink.muted">
                    <Text overflowWrap="anywhere">{searchAuthorLabel(hit)}</Text>
                    {timestamp ? <Text as="time" dateTime={timestamp.iso}>{timestamp.label}</Text> : <Text>Date unavailable</Text>}
                  </Flex>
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
                </Box>;
              })}
            </Box>
          )}
          {view?.hasMore && <Button size="sm" variant="ghost" mt={2} onClick={older}
            isDisabled={!view.canContinue}>Search older messages</Button>}
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}
