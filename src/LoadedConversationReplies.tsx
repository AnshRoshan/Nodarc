import { Box, Button, Flex, Text } from "@chakra-ui/react";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LOADED_REPLY_LIMIT, loadedReplyBranches, type LoadedReplyTarget } from "./chatLoadedReplyIndex";
import { searchTimestamp } from "./chatSearchFilters";

export default function LoadedConversationReplies({ messages, jump }: {
  messages: readonly unknown[];
  jump: (target: LoadedReplyTarget) => boolean;
}) {
  const id = useId();
  const [open,setOpen] = useState(false);
  const [root,setRoot] = useState<number | null>(null);
  const [page,setPage] = useState(0);
  const [unavailable,setUnavailable] = useState(false);
  const focusBranch = useRef<number | null>(null);
  const disclosure = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const index = useMemo(() => open ? loadedReplyBranches(messages,root === null ? undefined : {root,page}) : { branches:[], total:0 }, [open,messages,root,page]);
  const branch = index.branches.find(value => value.root === root);
  const pages = branch ? Math.ceil(branch.count / LOADED_REPLY_LIMIT) : 0;
  const currentPage = Math.min(page, Math.max(0,pages - 1));
  useLayoutEffect(() => {
    if (page !== currentPage) setPage(currentPage);
  }, [page,currentPage]);
  useLayoutEffect(() => {
    if (root !== null) heading.current?.focus({ preventScroll:true });
    else if (focusBranch.current !== null) {
      (list.current?.querySelector<HTMLElement>(`[data-reply-branch="${focusBranch.current}"]`) ?? disclosure.current)?.focus({ preventScroll:true });
      focusBranch.current = null;
    }
  }, [root,currentPage]);
  function back() {
    focusBranch.current = root; setRoot(null); setPage(0); setUnavailable(false);
  }
  return <Box mt={3}>
    <Button ref={disclosure} type="button" size="sm" variant="link" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => { setOpen(!open); setRoot(null); setPage(0); setUnavailable(false); focusBranch.current = null; }}>
      Replies in loaded messages
    </Button>
    {open && <Box id={id} mt={2} onKeyDown={event => {
      if (root !== null && event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.stopPropagation(); event.preventDefault(); back();
      }
    }}>
      <Text fontSize="xs" color="ink.muted">Connected replies in the messages already loaded in this conversation. Older or missing parents are not searched.</Text>
      {root === null ? <>
        <Text role="status" fontSize="sm" mt={2}>
          {index.total ? `Showing ${index.branches.length} of ${index.total} loaded reply ${index.total === 1 ? "branch" : "branches"}.` : "No connected reply branches in the loaded messages."}
        </Text>
        <Box as="ul" ref={list as never} aria-label="Loaded reply branches" listStyleType="none" m={0} p={0}>
          {index.branches.map(value => <Box as="li" key={value.root} py={1} borderBottomWidth="1px" borderColor="surface.border">
            <Flex align="center" gap={2} justify="space-between" flexWrap="wrap">
              <Box minW={0}>
                <Text fontSize="sm" overflowWrap="anywhere">{value.rows[0].author} · #{value.root}</Text>
                <Text fontSize="xs" color="ink.muted">{value.count - 1} loaded {value.count === 2 ? "reply" : "replies"} · {value.rows[0].directReplies} direct</Text>
              </Box>
              <Button type="button" size="sm" minH={{base:"44px",md:"32px"}} variant="ghost" data-reply-branch={value.root}
                aria-label={`Open loaded branch #${value.root}`} onClick={() => { setRoot(value.root); setPage(0); setUnavailable(false); }}>
                View branch
              </Button>
            </Flex>
          </Box>)}
        </Box>
      </> : <>
        <Flex align="center" justify="space-between" gap={2} mt={2} flexWrap="wrap">
          <Text as="h3" ref={heading} tabIndex={-1} fontSize="sm" fontWeight="semibold">Loaded branch #{root}</Text>
          <Button type="button" size="sm" minH={{base:"44px",md:"32px"}} variant="ghost" onClick={back}>Back to branches</Button>
        </Flex>
        {!branch ? <Text role="status" fontSize="sm">This branch is no longer available in the loaded view.</Text> :
          <>
            <Text fontSize="xs" color="ink.muted">Showing {currentPage * LOADED_REPLY_LIMIT + 1}–{currentPage * LOADED_REPLY_LIMIT + branch.rows.length} of {branch.count} loaded messages in this branch. The first loaded message may have an earlier parent.</Text>
            {pages > 1 && <Flex align="center" justify="space-between" gap={2} wrap="wrap" my={2}>
              <Button type="button" variant="outline" size="sm" minH={{base:"44px",md:"32px"}}
                aria-label="Previous loaded reply page" isDisabled={currentPage === 0}
                onClick={() => { setPage(currentPage - 1); setUnavailable(false); }}>Previous</Button>
              <Text role="status" fontSize="xs">Page {currentPage + 1} of {pages}</Text>
              <Button type="button" variant="outline" size="sm" minH={{base:"44px",md:"32px"}}
                aria-label="Next loaded reply page" isDisabled={currentPage + 1 >= pages}
                onClick={() => { setPage(currentPage + 1); setUnavailable(false); }}>Next</Button>
            </Flex>}
            <Box as="ol" aria-label="Loaded branch messages" listStyleType="none" m={0} p={0}>
              {branch.rows.map(row => {
                const timestamp = searchTimestamp(row.createdAt);
                return <Box as="li" key={row.id} borderBottomWidth="1px" borderColor="surface.border" py={1}>
                  <Flex align="center" justify="space-between" gap={2} flexWrap="wrap">
                    <Box minW={0}>
                      <Text fontSize="sm" overflowWrap="anywhere">{row.author} {timestamp && <Text as="time" fontSize="xs" color="ink.muted" dateTime={timestamp.iso}>· {timestamp.label}</Text>}</Text>
                      <Text fontSize="xs" color="ink.muted">{row.parent === null ? "First loaded message" : `Reply to #${row.parent}`} · {row.directReplies} direct {row.directReplies === 1 ? "reply" : "replies"}</Text>
                    </Box>
                    <Button type="button" size="sm" minH={{base:"44px",md:"32px"}} variant="ghost"
                      aria-label={`Show loaded message #${row.id}`}
                      onClick={() => { if (!jump({root:branch.root,id:row.id,parent:row.parent,page:currentPage})) setUnavailable(true); }}>
                      #{row.id}
                    </Button>
                  </Flex>
                </Box>;
              })}
            </Box>
          </>}
        {unavailable && <Text role="status" fontSize="sm">That reply is no longer available in the current loaded messages.</Text>}
      </>}
    </Box>}
  </Box>;
}
