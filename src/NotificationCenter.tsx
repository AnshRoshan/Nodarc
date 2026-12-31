import {
  Avatar,
  Badge,
  Box,
  Flex,
  Icon,
  IconButton,
  Popover,
  PopoverBody,
  PopoverContent,
  PopoverTrigger,
  Text,
  Tooltip,
  VStack,
  VisuallyHidden,
  useDisclosure,
} from "@chakra-ui/react";
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  VscBell,
  VscBellDot,
  VscComment,
  VscChromeClose,
  VscMailRead,
  VscTrash,
} from "react-icons/vsc";

import { overviewThreads, ChatNotificationTarget, emptyNotificationLedger, advanceNotificationLedger, visibleInboxEvents } from "./chatOverviewScope";
import ChatAvatar from "./ChatAvatar";
import { notificationMention } from "./desktopNotifications";
import * as api from "./api";
import { Member } from "./api";
import { EmptyState } from "./ui";

// A single in-app notification event derived from the overview poll.
export type NotificationEvent = {
  id: string; // thread key + last_id to deduplicate
  threadKey: string; // "g:123" or "dm:456"
  senderId: number;
  messageId: number;
  target: ChatNotificationTarget;
  senderName: string;
  body: string;
  at: number; // unix timestamp
  isMention: boolean;
  isGroup: boolean;
};

type Props = {
  overview: api.ChatOverview | null;
  members: Member[];
  me: { email: string; name: string };
  viewingKey: string | null;
  onNavigate: (target: ChatNotificationTarget) => void;
};

// Extract a short preview from a message body.
function preview(body: string | null): string {
  if (!body) return "New message";
  return (
    body
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "📷 Photo")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[`*_~>#|]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120) || "New message"
  );
}

// Relative time for notification timestamps.
function notifTime(unix: number) {
  if (!unix) return "";
  const s = Math.max(0, Math.floor(Date.now() / 1000) - unix);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export default function NotificationCenter({
  overview,
  members,
  me,
  viewingKey,
  onNavigate,
}: Props) {
  const [history, setHistory] = useState(() => emptyNotificationLedger<NotificationEvent>());
  const { isOpen, onOpen, onClose } = useDisclosure();
  const [mentionsOnly, setMentionsOnly] = useState(false);
  const countId = useId();
  const filterHintId = useId();
  const clearHintId = useId();
  const triggerButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const lastInboxFocus = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const myMember = members.find((m) => m.email === me.email);
    setHistory(prior => advanceNotificationLedger(prior, overview, viewingKey,
      ({ key, target, summary: s }) => {
        if (s.last_sender === myMember?.id) return null;
        const sender = members.find(m => m.id === s.last_sender);
        return {
          id: `${key}:${s.last_id}`,
          threadKey: key,
          messageId: s.last_id,
          target,
          senderId: s.last_sender,
          senderName: sender?.name || sender?.email || "Someone",
          body: preview(s.body),
          at: s.at,
          isMention: notificationMention(s.body, myMember, members, target.kind === "group"),
          isGroup: target.kind === "group",
        };
      }));
  }, [overview, members, me, viewingKey]);

  const threads = overview ? overviewThreads(overview) : [];
  const visibleEvents = visibleInboxEvents(history.events, overview, viewingKey);
  // Filter only the already-admitted in-memory ledger; this is not a mention
  // search or a change to delivery preferences, unread counts or watermarks.
  const shownEvents = mentionsOnly
    ? visibleEvents.filter(event => event.isMention)
    : visibleEvents;
  const totalUnread = threads.reduce(
    (sum, { key, summary }) => sum + (key === viewingKey ? 0 : summary.unread), 0,
  );

  useLayoutEffect(() => {
    if (!isOpen) {
      lastInboxFocus.current = null;
      return;
    }
    // A read marker, scope update or revoked conversation may remove a
    // focused event. Do not leave focus on the page body, and never steal it
    // from an intentional move to another control.
    const prior = lastInboxFocus.current;
    if (prior && !prior.isConnected && document.activeElement === document.body) {
      closeButton.current?.focus({ preventScroll: true });
    }
  }, [isOpen, shownEvents]);

  function closeInbox() {
    setMentionsOnly(false);
    onClose();
  }

  // Intentional close (including Escape and opening a conversation) has a
  // known destination. Do not rely on a motion timeout or steal focus back
  // after an ordinary Tab or outside pointer interaction.
  function dismissInbox() {
    triggerButton.current?.focus({ preventScroll: true });
    closeInbox();
  }

  function escapeInbox(event: KeyboardEvent) {
    if (!isOpen || event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    dismissInbox();
  }

  function navigateTo(evt: NotificationEvent) {
    dismissInbox();
    setHistory(prior => ({ ...prior, events: prior.events.filter(e => e.id !== evt.id) }));
    onNavigate(evt.target);
  }

  function clearAll() {
    // A view filter never authorizes clearing notifications hidden by it.
    if (mentionsOnly) return;
    // The clear button disappears when its last saved event is removed.
    closeButton.current?.focus({ preventScroll: true });
    setHistory(prior => ({ ...prior, events: [] }));
    // Already observed messages must not be re-added by the next poll.
  }

  return (
    <Popover
      isOpen={isOpen}
      onOpen={onOpen}
      onClose={closeInbox}
      placement="bottom-end"
      initialFocusRef={closeButton}
      closeOnEsc={false}
    >
      <VisuallyHidden id={countId}>
        {!overview ? "Unread notifications unavailable" : `${totalUnread} unread ${totalUnread === 1 ? "message" : "messages"}`}
      </VisuallyHidden>
      <Tooltip label="Notifications" openDelay={300}>
        <PopoverTrigger>
          <IconButton
            ref={triggerButton}
            aria-label="Notifications"
            onKeyDown={escapeInbox}
            aria-describedby={countId}
            icon={
              <Box position="relative" boxSize="20px" display="flex" alignItems="center" justifyContent="center">
                <Icon
                  as={totalUnread > 0 ? VscBellDot : VscBell}
                  boxSize={5}
                  color={totalUnread > 0 ? "accent.base" : "ink.subtle"}
                />
                {totalUnread > 0 && (
                  <Box
                    aria-hidden="true"
                    position="absolute"
                    top="-5px"
                    right="-7px"
                    minW="14px"
                    h="14px"
                    px="3px"
                    bg="brand.500"
                    color="white"
                    borderRadius="full"
                    fontSize="8.5px"
                    fontWeight={700}
                    lineHeight="14px"
                    textAlign="center"
                    pointerEvents="none"
                    sx={{
                      boxShadow: "0 0 0 2px var(--chakra-colors-surface-bg)",
                    }}
                  >
                    {totalUnread > 9 ? "9+" : totalUnread}
                  </Box>
                )}
              </Box>
            }
            variant="ghost"
            size="md"
            _hover={{ color: "ink.base", bg: "surface.hover" }}
            position="relative"
          />
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        aria-label="Notifications"
        w="min(380px, calc(100vw - 16px))"
        maxH="70vh"
        display="flex"
        flexDirection="column"
        // Chakra's motion layer can retain closed children. A closed filter
        // must not leave native input/row tab stops in an invisible panel.
        style={isOpen ? undefined : { display: "none" }}
        aria-hidden={!isOpen || undefined}
        overflow="hidden"
        onKeyDown={escapeInbox}
        onFocusCapture={(event) => {
          if (event.target instanceof HTMLElement) lastInboxFocus.current = event.target;
        }}
        onBlurCapture={(event) => {
          const next = event.relatedTarget;
          if (next instanceof Node && next !== document.body && !event.currentTarget.contains(next)) {
            lastInboxFocus.current = null;
          }
        }}
      >
        <Flex
          align="center"
          justify="space-between"
          px={4}
          py={3}
          borderBottom="1px solid"
          borderColor="surface.border"
          bg="surface.panel2"
          flexShrink={0}
        >
          <Flex align="center" gap={2}>
            <Text textStyle="eyebrow">Notifications</Text>
            {totalUnread > 0 && (
              <Badge colorScheme="brand" variant="subtle" fontSize="0.65rem">
                {totalUnread}
              </Badge>
            )}
          </Flex>
          <Flex align="center" gap={1}>
            {!mentionsOnly && visibleEvents.length > 0 && (
              <>
                <VisuallyHidden id={clearHintId}>
                  Clears all saved notifications without marking messages read.
                </VisuallyHidden>
                <IconButton
                  aria-label="Clear notifications"
                  aria-describedby={clearHintId}
                  icon={<Icon as={VscTrash} boxSize="13px" />}
                  size="xs"
                  variant="ghost"
                  color="ink.subtle"
                  _hover={{ color: "state.bad", bg: "surface.hover" }}
                  onClick={clearAll}
                />
              </>
            )}
            <IconButton
              ref={closeButton}
              aria-label="Close notifications"
              icon={<Icon as={VscChromeClose} boxSize="14px" />}
              size="xs"
              variant="ghost"
              color="ink.subtle"
              _hover={{ color: "ink.base", bg: "surface.hover" }}
              onClick={dismissInbox}
            />
          </Flex>
        </Flex>
        <Box px={4} pt={1} pb={2} flexShrink={0} borderBottomWidth="1px" borderColor="surface.border">
          <Flex align="center" justify="space-between" gap={2} flexWrap="wrap">
            <Flex as="label" align="center" gap={2} minH={{ base: "44px", md: "32px" }}
              cursor="pointer" borderRadius="md" _focusWithin={{ bg: "surface.hover" }}>
              <input type="checkbox" checked={mentionsOnly} disabled={!isOpen}
                aria-describedby={filterHintId}
                style={{ accentColor: "var(--chakra-colors-brand-400)" }}
                onChange={event => setMentionsOnly(event.target.checked)} />
              <Text as="span" fontSize="sm">Mentions only</Text>
            </Flex>
            <Text role="status" fontSize="xs" color="ink.muted">
              {shownEvents.length} of {visibleEvents.length} saved
            </Text>
          </Flex>
          <Text id={filterHintId} fontSize="xs" color="ink.muted">
            Detected mentions in saved message previews, not full history.
            {mentionsOnly && visibleEvents.length > 0 && " Turn off to clear all notifications."}
          </Text>
        </Box>
        <PopoverBody p={0} overflowY="auto" flex="1 1 auto" minH={0}>
          {shownEvents.length === 0 ? (
            <EmptyState
              icon={<Icon as={VscMailRead} fontSize="20px" />}
              title={!overview ? "Notifications unavailable" : mentionsOnly ? "No saved mentions" : totalUnread > 0 ? "No saved notifications" : "All caught up"}
              hint={!overview ? "Waiting for the current workspace." : mentionsOnly ? "Turn off Mentions only to see other saved notifications." : "Mentions and new threads show up here while you are working elsewhere."}
            />
          ) : (
            <VStack align="stretch" spacing={0} className="cx-stagger">
              {shownEvents.map((evt) => (
                <Flex
                  key={evt.id}
                  as="button"
                  type="button"
                  textAlign="left"
                  w="100%"
                  align="flex-start"
                  gap={3}
                  px={4}
                  py={3}
                  cursor="pointer"
                  borderBottom="1px solid"
                  borderColor="surface.border"
                  position="relative"
                  transition="background 0.12s var(--cx-ease-soft)"
                  _hover={{ bg: "surface.hover" }}
                  onClick={() => navigateTo(evt)}
                >
                  {/* Unread marker: a hairline on the reading edge, not a filled row. */}
                  <Box
                    position="absolute"
                    left={0}
                    top="8px"
                    bottom="8px"
                    w="2px"
                    borderRadius="full"
                    bg="accent.base"
                  />
                  <Box flexShrink={0} mt={0.5}>
                    <ChatAvatar name={evt.senderName} size={32} />
                  </Box>
                  <Box flex={1} minW={0}>
                    <Flex align="center" gap={1.5} mb={0.5}>
                      <Text fontSize="xs" fontWeight={600} isTruncated>
                        {evt.senderName}
                      </Text>
                      {evt.isMention && (
                        <Badge colorScheme="brand" fontSize="0.55rem" variant="subtle">
                          mention
                        </Badge>
                      )}
                      {evt.isGroup && (
                        <Badge
                          colorScheme="purple"
                          fontSize="0.55rem"
                          variant="subtle"
                        >
                          group
                        </Badge>
                      )}
                    </Flex>
                    <Text fontSize="xs" color="ink.muted" noOfLines={2}>
                      {evt.body}
                    </Text>
                    <Text fontSize="0.65rem" color="ink.subtle" mt={1}>
                      {notifTime(evt.at)}
                    </Text>
                  </Box>
                  <Icon
                    as={VscComment}
                    boxSize="12px"
                    color="ink.subtle"
                    mt={1}
                    flexShrink={0}
                  />
                </Flex>
              ))}
            </VStack>
          )}
        </PopoverBody>
      </PopoverContent>
    </Popover>
  );
}
