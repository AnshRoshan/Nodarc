import { Box, Button, Flex, Icon, IconButton, Input, Select, Text } from "@chakra-ui/react";
import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { VscClose } from "react-icons/vsc";
import { filterLoadedChatFiles, MAX_LOADED_CHAT_NAME_FILTER, readLoadedChatFiles, type LoadedChatFile, type LoadedChatFileFilter } from "./chatLoadedFileIndex";

// This disclosure lives inside conversation search, not in every message or
// in the narrow chat header. No thumbnails, prefetch, download or server calls.
export default function LoadedConversationFiles({ timeline, messages, jump }: {
  timeline: RefObject<HTMLElement>; messages: readonly unknown[];
  jump: (file: LoadedChatFile) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState<LoadedChatFile[]>([]);
  const [limit, setLimit] = useState(20);
  const [filter, setFilter] = useState<LoadedChatFileFilter>("all");
  const [nameQuery, setNameQuery] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  const [unavailable, setUnavailable] = useState(false);
  const id = useId();
  const { counts, matches } = filterLoadedChatFiles(files, filter, nameQuery);
  function changeName(value: string) {
    setNameQuery(value.slice(0, MAX_LOADED_CHAT_NAME_FILTER));
    setLimit(20);
    setUnavailable(false);
  }
  function clearName() {
    changeName("");
    nameInput.current?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    if (open) setFiles(readLoadedChatFiles(timeline.current));
  }, [open, messages, timeline]);
  return <Box mt={3}>
    <Button type="button" size="sm" variant="link" minH={{ base: "44px", md: "36px" }}
      sx={{ "@media (pointer: coarse)": { minHeight: "44px" } }}
      aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => { setOpen(!open); setLimit(20); setFilter("all"); setNameQuery(""); setUnavailable(false); if (open) setFiles([]); }}>
      Files in loaded messages
    </Button>
    {open && <Box id={id} mt={2}>
      <Text fontSize="xs" color="ink.muted">From the messages loaded in this conversation, newest first. Load older messages in chat to see more.</Text>
      <Select aria-label="Attachment type" maxW="100%" mt={2} size="sm" minH={{ base: "44px", md: "36px" }}
        value={filter} onChange={e => {
          const next = e.target.value;
          if (next !== "all" && next !== "images" && next !== "files") return;
          setFilter(next);
          setLimit(20);
          setUnavailable(false);
        }}>
        <option value="all">All ({counts.all})</option>
        <option value="images">Images ({counts.images})</option>
        <option value="files">Files and audio ({counts.files})</option>
      </Select>
      <Flex mt={2} gap={1} align="center">
        <Input ref={nameInput} aria-label="Filter loaded attachments by name" placeholder="Filter by name…"
          autoComplete="off" maxLength={MAX_LOADED_CHAT_NAME_FILTER} size="sm" flex={1} minW={0}
          minH={{ base: "44px", md: "36px" }} sx={{ "@media (pointer: coarse)": { minHeight: "44px" } }}
          value={nameQuery} onChange={e => changeName(e.target.value)} onKeyDown={event => {
            if (event.key === "Escape" && nameQuery && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.stopPropagation();
              clearName();
            }
          }} />
        {nameQuery && <IconButton type="button" size="sm" variant="ghost" flexShrink={0}
          aria-label="Clear attachment name filter" title="Clear attachment name filter"
          icon={<Icon as={VscClose} boxSize="16px" />}
          w={{ base: "44px", md: "36px" }} h={{ base: "44px", md: "36px" }}
          minW={{ base: "44px", md: "36px" }} minH={{ base: "44px", md: "36px" }}
          sx={{ "@media (pointer: coarse)": { width: "44px", height: "44px", minWidth: "44px", minHeight: "44px" } }}
          onClick={clearName} />}
      </Flex>
      <Text role="status" fontSize="sm" mt={2}>
        {!matches.length
          ? nameQuery.trim() ? "No attachment names match in the loaded messages."
            : filter === "images" ? "No images in the loaded messages."
            : filter === "files" ? "No files or audio in the loaded messages."
              : "No attachments in the loaded messages."
          : `Showing ${Math.min(limit, matches.length)} of ${matches.length} matching attachments in loaded messages.`}
      </Text>
      {matches.length > 0 && <Box as="ul" aria-label="Conversation attachments" listStyleType="none" m={0} p={0}>
        {matches.slice(0, limit).map(file => <Box as="li" key={file.message + ":" + file.locator} my={1}>
          <Button type="button" size="sm" variant="ghost" maxW="100%" minH={{ base: "44px", md: "36px" }} h="auto"
            justifyContent="flex-start" textAlign="left" whiteSpace="normal" overflowWrap="anywhere"
            aria-label={`Show ${file.name} in message ${file.message}`}
            onClick={() => { if (!jump(file)) { setUnavailable(true); setFiles(readLoadedChatFiles(timeline.current)); } }}>
            {file.name}
          </Button>
        </Box>)}
      </Box>}
      {matches.length > limit && <Button size="sm" type="button" variant="link"
        minH={{ base: "44px", md: "36px" }} sx={{ "@media (pointer: coarse)": { minHeight: "44px" } }}
        onClick={() => setLimit(limit + 20)}>Show more files</Button>}
      {unavailable && <Text role="status" fontSize="sm">That attachment is no longer in the loaded messages.</Text>}
    </Box>}
  </Box>;
}
