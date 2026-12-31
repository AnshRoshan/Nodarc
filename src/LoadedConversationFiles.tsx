import { Box, Button, Text } from "@chakra-ui/react";
import { useId, useLayoutEffect, useState, type RefObject } from "react";
import { readLoadedChatFiles, type LoadedChatFile } from "./chatLoadedFileIndex";

// This disclosure lives inside conversation search, not in every message or
// in the narrow chat header. No thumbnails, prefetch, download or server calls.
export default function LoadedConversationFiles({ timeline, messages, jump }: {
  timeline: RefObject<HTMLElement>; messages: readonly unknown[];
  jump: (file: LoadedChatFile) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState<LoadedChatFile[]>([]);
  const [limit, setLimit] = useState(20);
  const [unavailable, setUnavailable] = useState(false);
  const id = useId();
  useLayoutEffect(() => {
    if (open) setFiles(readLoadedChatFiles(timeline.current));
  }, [open, messages, timeline]);
  return <Box mt={3}>
    <Button type="button" size="sm" variant="link" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => { setOpen(!open); setLimit(20); setUnavailable(false); if (open) setFiles([]); }}>
      Files in loaded messages
    </Button>
    {open && <Box id={id} mt={2}>
      <Text fontSize="xs" color="ink.muted">From the messages loaded in this conversation, newest first. Load older messages in chat to see more.</Text>
      {!files.length && <Text role="status" fontSize="sm" mt={2}>No attachments in the loaded messages.</Text>}
      {files.length > 0 && <Box as="ul" aria-label="Conversation attachments" listStyleType="none" m={0} p={0}>
        {files.slice(0, limit).map(file => <Box as="li" key={file.message + ":" + file.locator} my={1}>
          <Button type="button" size="sm" variant="ghost" maxW="100%" minH={{ base: "44px", md: "36px" }} h="auto"
            justifyContent="flex-start" textAlign="left" whiteSpace="normal" overflowWrap="anywhere"
            aria-label={`Show ${file.name} in message ${file.message}`}
            onClick={() => { if (!jump(file)) { setUnavailable(true); setFiles(readLoadedChatFiles(timeline.current)); } }}>
            {file.name}
          </Button>
        </Box>)}
      </Box>}
      {files.length > limit && <Button size="sm" type="button" variant="link" onClick={() => setLimit(limit + 20)}>Show more files</Button>}
      {unavailable && <Text role="status" fontSize="sm">That attachment is no longer in the loaded messages.</Text>}
    </Box>}
  </Box>;
}
