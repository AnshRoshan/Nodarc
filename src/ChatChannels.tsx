import {
  Badge,
  Box,
  Button,
  Center,
  Collapse,
  Flex,
  HStack,
  Icon,
  IconButton,
  Input,
  Switch,
  Text,
} from "@chakra-ui/react";
import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  VscCheck,
  VscChevronDown,
  VscClose,
  VscSearch,
  VscSettingsGear,
} from "react-icons/vsc";

import {
  ChatPrefs,
  FONT_LABELS,
  WALLPAPERS,
  WALLPAPER_IDS,
  WallpaperId,
} from "./ChatView";
import { Group, GroupThreadSummary, Me, Member } from "./api";
import ChatAvatar from "./ChatAvatar";
import type { DraftContext, DraftPresence, DraftTarget } from "./chatDraftBank";
import {
  ConversationFilter,
  conversationMatchesFilter,
  emptyConversationLabel,
} from "./chatConversationFilter";

export type ChatTarget = { kind: "group" } | { kind: "dm"; userId: number };

type NavigationDrafts = { source: DraftPresence; context: DraftContext | null };
type RowDraft = NavigationDrafts & { target: DraftTarget };

type Props = {
  me: Me;
  groups: Group[];
  activeGroupId: number | null;
  groupThreads: Record<number, GroupThreadSummary>;
  members: Member[];
  target: ChatTarget;
  onSelect: (t: ChatTarget) => void;
  onSelectGroup: (id: number) => void;
  dmUnread?: Record<number, number>;
  dmPreview?: Record<number, string>;
  dmAt?: Record<number, number>;
  draftPresence?: NavigationDrafts;
  presence?: Record<number, boolean>;
  // Chat appearance prefs — the sidebar hosts the wallpaper picker.
  prefs: ChatPrefs;
  onPrefsChange: (p: ChatPrefs) => void;
};

// Compact "time of last message" for the chat list: time for today,
// "Yesterday", then day/month, matching WhatsApp/Telegram list rows.
function listTime(unix: number) {
  const d = new Date(unix * 1000);
  const today = new Date();
  const yst = new Date();
  yst.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString())
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (d.toDateString() === yst.toDateString()) return "Yesterday";
  if (d.getFullYear() === today.getFullYear())
    return d.toLocaleDateString([], { day: "numeric", month: "short" });
  return d.toLocaleDateString([], {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

/** Mono section caption with the live count — the mockup's "DIRECT MESSAGES (7)". */
function SectionLabel({ label, count }: { label: string; count: number }) {
  return (
    <Flex align="center" gap={2} px={4} pt={3} pb={1.5}>
      <Text
        flex={1}
        fontSize="9.5px"
        fontWeight={700}
        letterSpacing="0.09em"
        textTransform="uppercase"
        fontFamily="mono"
        color="ink.subtle"
      >
        {label}
      </Text>
      <Text fontSize="9.5px" fontFamily="mono" color="ink.subtle">
        {count}
      </Text>
    </Flex>
  );
}

// Observe a single already-admitted row. The boolean snapshot is stable
// while editing retained text and never includes the text or other targets.
function DraftIndicator({ source, context, target }: RowDraft) {
  const retained = useSyncExternalStore(source.subscribe, () => source.has(context, target));
  return retained ? (
    <Text as="span" fontSize="xs" fontWeight={600} color="state.warn" flexShrink={0}>Draft</Text>
  ) : null;
}

function Row({
  active,
  label,
  sub,
  avatarName,
  badge,
  draft,
  unread = 0,
  online,
  time,
  accent = "brand.500",
  onClick,
}: {
  active: boolean;
  label: string;
  sub?: string;
  avatarName?: string;
  badge?: string;
  draft?: RowDraft;
  unread?: number;
  online?: boolean; // undefined => no presence dot (e.g. group chats)
  time?: string;
  accent?: string;
  onClick: () => void;
}) {
  const strong = active || unread > 0;
  return (
    <HStack
      as="button"
      type="button"
      textAlign="start"
      aria-current={active ? "true" : undefined}
      _focusVisible={{ outline: "2px solid", outlineColor: "brand.400", outlineOffset: "-2px" }}
      px={2.5}
      py={2.5}
      mx={2}
      spacing={2.5}
      borderRadius="lg"
      cursor="pointer"
      bg={active ? "accent.tint" : "transparent"}
      transition="background 0.12s var(--cx-ease-soft)"
      _hover={{ bg: active ? "accent.tint" : "surface.hover" }}
      onClick={onClick}
    >
      <Box position="relative" flexShrink={0}>
        <ChatAvatar name={avatarName || "?"} size={32} />
        {online !== undefined && (
          <Box
            position="absolute"
            bottom="-1px"
            right="-1px"
            boxSize="11px"
            borderRadius="full"
            bg={online ? "state.ok" : "ink.subtle"}
            border="2px solid"
            borderColor="surface.panel"
            title={online ? "Online" : "Offline"}
          />
        )}
      </Box>
      <Box minW={0} flex={1}>
        <Flex justify="space-between" align="center" gap={2}>
          <Text
            fontSize="sm"
            fontWeight={strong ? 600 : 500}
            color={strong ? "ink.base" : "ink.muted"}
            isTruncated
          >
            {label}
          </Text>
          <Text
            fontSize="11px"
            fontWeight={active ? 600 : 400}
            color={unread > 0 && !active ? "brand.400" : "ink.subtle"}
            flexShrink={0}
          >
            {time}
          </Text>
        </Flex>
        <Flex justify="space-between" align="center" gap={2} mt="1px">
          <Flex minW={0} flex={1} align="center" gap={1}>
            {draft && <DraftIndicator {...draft} />}
            <Text
              fontSize="xs"
              minW={0}
              color={unread > 0 ? "ink.muted" : "ink.subtle"}
              isTruncated
            >
              {sub || "\u00A0"}
            </Text>
          </Flex>
          {badge && (
            <Badge
              colorScheme="brand"
              variant="subtle"
              fontSize="0.55rem"
              flexShrink={0}
            >
              {badge}
            </Badge>
          )}
          {unread > 0 && !active && (
            <Center
              minW="20px"
              h="20px"
              px="6px"
              borderRadius="full"
              bg="brand.500"
              color="white"
              fontSize="11px"
              fontWeight={700}
              flexShrink={0}
            >
              {unread > 99 ? "99+" : unread}
            </Center>
          )}
        </Flex>
      </Box>
    </HStack>
  );
}

function ChatChannels({
  me,
  groups,
  activeGroupId,
  groupThreads,
  members,
  target,
  onSelect,
  onSelectGroup,
  dmUnread,
  dmPreview,
  dmAt,
  draftPresence,
  presence,
  prefs,
  onPrefsChange,
}: Props) {
  const [query, setQuery] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  function clearConversationSearch() {
    setQuery("");
    searchInput.current?.focus({ preventScroll: true });
  }
  // People first: this is a messenger, and the thing you came to do is write
  // to a person, not browse channels.
  const [tab, setTab] = useState<ConversationFilter>("people");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const q = query.trim().toLowerCase();

  const peers = useMemo(
    () => members.filter((m) => m.email !== me.email),
    [members, me.email],
  );

  // Group conversations split by their visibility layer — the chat sidebar is
  // a real messenger list now (personal / groups / org), not a single
  // "Workspace" channel behind a switcher. Each group is its own conversation.
  const groupLabel = (g: Group) =>
    g.scope === "personal" ? "Personal" : g.name;

  // Unified conversation list sorted by last activity — when a message lands
  // anywhere, that conversation bubbles to the top like any real messenger.
  type Item = { kind: "dm"; member: Member } | { kind: "group"; group: Group };
  const items = useMemo(() => {
    const dmItems: Item[] = peers.map((member) => ({ kind: "dm", member }));
    const groupItems: Item[] = groups.map(
      (group) => ({ kind: "group", group }),
    );
    const atOf = (it: Item) =>
      it.kind === "dm"
        ? (dmAt?.[it.member.id] ?? 0)
        : (groupThreads[it.group.id]?.at ?? 0);
    return [...dmItems, ...groupItems].sort((a, b) => atOf(b) - atOf(a));
  }, [peers, groups, dmAt, groupThreads]);

  const itemMatches = (it: Item) => {
    if (!q) return true;
    return it.kind === "dm"
      ? (it.member.name + " " + it.member.email).toLowerCase().includes(q)
      : groupLabel(it.group).toLowerCase().includes(q);
  };

  const renderItem = (it: Item) => {
    if (it.kind === "dm") {
      const p = it.member;
      return (
        <Row
          key={`dm-${p.id}`}
          active={target.kind === "dm" && target.userId === p.id}
          avatarName={p.name || p.email}
          label={p.name || p.email}
          sub={dmPreview?.[p.id]}
          draft={draftPresence && { ...draftPresence, target: { kind: "dm", id: p.id } }}
          badge={p.role === "admin" ? "admin" : undefined}
          unread={dmUnread?.[p.id]}
          online={presence?.[p.id] ?? false}
          time={dmAt?.[p.id] ? listTime(dmAt[p.id]) : undefined}
          onClick={() => onSelect({ kind: "dm", userId: p.id })}
        />
      );
    }
    const g = it.group;
    const t = groupThreads[g.id];
    return (
      <Row
        key={`g-${g.id}`}
        active={target.kind === "group" && activeGroupId === g.id}
        avatarName={groupLabel(g)}
        label={groupLabel(g)}
        sub={t?.body ?? "No messages yet"}
        draft={draftPresence && { ...draftPresence, target: { kind: "group", id: g.id } }}
        unread={t?.unread}
        time={t && t.at ? listTime(t.at) : undefined}
        onClick={() => onSelectGroup(g.id)}
      />
    );
  };

  const visible = items.filter(
    (it) =>
      itemMatches(it) &&
      conversationMatchesFilter(
        tab,
        it.kind,
        it.kind === "dm" ? dmUnread?.[it.member.id] : groupThreads[it.group.id]?.unread,
      ),
  );
  // The list is two different things — rooms and people — so it is labelled as
  // two sections rather than one undifferentiated column.
  const groupRows = visible.filter((it) => it.kind === "group");
  const dmRows = visible.filter((it) => it.kind === "dm");

  return (
    <Flex direction="column" flex={1} minH={0} overflowY="auto" py={2}>
      {/* WhatsApp-style search box at the top of the chat list. */}
      <Box px={3} pb={2} flexShrink={0}>
        <Flex
          align="center"
          gap={2}
          bg="surface.hover"
          borderRadius="lg"
          px={2.5}
          minH={{ base: "44px", md: "32px" }}
          sx={{ "@media (pointer: coarse)": { minHeight: "44px" } }}
        >
          <Icon as={VscSearch} color="ink.subtle" flexShrink={0} />
          <Input
            ref={searchInput}
            variant="unstyled"
            size="sm"
            fontSize="sm"
            flex={1}
            minW={0}
            aria-label="Search conversations or people"
            placeholder="Search conversations or people…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                clearConversationSearch();
              }
            }}
          />
          {query && (
            <IconButton
              type="button"
              aria-label="Clear conversation search"
              title="Clear conversation search"
              icon={<Icon as={VscClose} boxSize="14px" />}
              variant="ghost"
              size="xs"
              color="ink.subtle"
              flexShrink={0}
              w={{ base: "44px", md: "28px" }}
              h={{ base: "44px", md: "28px" }}
              minW={{ base: "44px", md: "28px" }}
              minH={{ base: "44px", md: "28px" }}
              sx={{ "@media (pointer: coarse)": { width: "44px", height: "44px", minWidth: "44px", minHeight: "44px" } }}
              onClick={clearConversationSearch}
            />
          )}
        </Flex>
      </Box>

      {/* Keep both pairs together when the conversation sidebar is narrow.
          Filtering changes the list only; the selected chat is not changed. */}
      <Box px={3} pb={2} flexShrink={0}>
        <Flex role="group" aria-label="Conversation filters" wrap="wrap"
          gap={1} bg="surface.hover" borderRadius="lg" p="3px">
          {([
            [["people", "People"], ["groups", "Groups"]],
            [["all", "All"], ["unread", "Unread"]],
          ] as const).map((pair) => (
            <Flex key={pair[0][0]} flex="1 1 110px" minW={0} gap={1}>
              {pair.map(([id, label]) => (
                <Box
                  key={id}
                  as="button"
                  type="button"
                  aria-pressed={tab === id}
                  flex={1}
                  minW={0}
                  minH={{ base: "44px", md: "34px" }}
                  py="5px"
                  px="3px"
                  borderRadius="md"
                  fontSize="12px"
                  fontWeight={600}
                  userSelect="none"
                  transition="all 0.15s var(--cx-ease-soft)"
                  border="1px solid"
                  borderColor={tab === id ? "brand.500" : "transparent"}
                  bg={tab === id ? "accent.tint" : "transparent"}
                  color={tab === id ? "brand.300" : "ink.muted"}
                  _hover={tab === id ? undefined : { color: "ink.base" }}
                  _focusVisible={{ outline: "2px solid", outlineColor: "brand.400", outlineOffset: "-2px" }}
                  onClick={() => setTab(id)}
                >
                  {label}
                </Box>
              ))}
            </Flex>
          ))}
        </Flex>
      </Box>

      {/* Chat appearance settings — collapsed under one toggle button. */}
      <Box px={3} pb={2} flexShrink={0}>
        <Flex
          as="button"
          type="button"
          align="center"
          justify="space-between"
          w="100%"
          px={2}
          py={1.5}
          borderRadius="md"
          bg={settingsOpen ? "surface.hover" : "transparent"}
          _hover={{ bg: "surface.hover" }}
          onClick={() => setSettingsOpen((o) => !o)}
          aria-expanded={settingsOpen}
        >
          <HStack spacing={1.5}>
            <Icon as={VscSettingsGear} color="ink.subtle" boxSize="14px" />
            <Text
              fontSize="12px"
              fontWeight={600}
              color="ink.muted"
              userSelect="none"
            >
              Chat appearance
            </Text>
          </HStack>
          <Icon
            as={VscChevronDown}
            boxSize="14px"
            color="ink.subtle"
            transform={settingsOpen ? "rotate(180deg)" : undefined}
            transition="transform 0.15s"
          />
        </Flex>

        <Collapse in={settingsOpen} unmountOnExit>
          <Box pt={2}>
            <HStack spacing={1.5}>
              {WALLPAPER_IDS.map((k) => {
                const w = WALLPAPERS[k];
                const active = prefs.wallpaper === k;
                return (
                  <Box
                    key={k}
                    as="button"
                    type="button"
                    aria-label={`Wallpaper: ${w.label}`}
                    title={w.label}
                    position="relative"
                    flex={1}
                    h="40px"
                    borderRadius="md"
                    border="1px solid"
                    borderColor={active ? "brand.400" : "surface.borderStrong"}
                    overflow="hidden"
                    boxShadow={
                      active
                        ? "0 0 0 2px var(--chakra-colors-brand-400)"
                        : undefined
                    }
                    _hover={{ borderColor: "brand.300" }}
                    onClick={() => onPrefsChange({ ...prefs, wallpaper: k })}
                    bg={w.url ? undefined : "surface.hover"}
                  >
                    {w.url ? (
                      <Box
                        position="absolute"
                        inset={0}
                        style={{
                          backgroundImage: `url("${w.url}")`,
                          backgroundColor: w.color,
                          backgroundSize: "cover",
                          backgroundPosition: "center",
                        }}
                      />
                    ) : (
                      <Center position="absolute" inset={0} color="ink.subtle">
                        <Box
                          boxSize="18px"
                          borderRadius="full"
                          border="2px solid"
                          borderColor="ink.subtle"
                          opacity={0.8}
                        />
                      </Center>
                    )}
                    {active && (
                      <Center position="absolute" inset={0}>
                        <Icon
                          as={VscCheck}
                          boxSize="14px"
                          color="white"
                          bg="rgba(0,0,0,0.45)"
                          borderRadius="full"
                          p="1px"
                        />
                      </Center>
                    )}
                  </Box>
                );
              })}
            </HStack>

            {/* Message size */}
            <HStack
              spacing={1.5}
              mt={2.5}
              justify="space-between"
              align="center"
            >
              <Text
                fontSize="xs"
                fontWeight={600}
                color="ink.muted"
                flexShrink={0}
              >
                Message size
              </Text>
              <HStack spacing={1}>
                {(["sm", "md", "lg"] as ChatPrefs["fontSize"][]).map((s) => (
                  <Button
                    key={s}
                    size="xs"
                    h="22px"
                    px={2}
                    minW="auto"
                    fontSize="11px"
                    variant={prefs.fontSize === s ? "solid" : "ghost"}
                    colorScheme={prefs.fontSize === s ? "brand" : undefined}
                    onClick={() => onPrefsChange({ ...prefs, fontSize: s })}
                  >
                    {FONT_LABELS[s]}
                  </Button>
                ))}
              </HStack>
            </HStack>

            {/* Enter to send */}
            <Flex justify="space-between" align="center" gap={3} mt={2.5}>
              <Box minW={0}>
                <Text fontSize="xs" fontWeight={600} color="ink.muted">
                  Enter to send
                </Text>
                <Text fontSize="10px" color="ink.subtle">
                  {prefs.enterToSend
                    ? "Enter sends · Shift+Enter adds a line"
                    : "Enter adds a line · Ctrl+Enter sends"}
                </Text>
              </Box>
              <Switch
                size="sm"
                colorScheme="brand"
                isChecked={prefs.enterToSend}
                onChange={(e) =>
                  onPrefsChange({ ...prefs, enterToSend: e.target.checked })
                }
              />
            </Flex>
          </Box>
        </Collapse>
      </Box>

      {groupRows.length > 0 && (
        <SectionLabel label="Group channels" count={groupRows.length} />
      )}
      {groupRows.map(renderItem)}
      {groupRows.length > 0 && dmRows.length > 0 && (
        <Box h="1px" bg="surface.border" mx={4} my={2} />
      )}
      {dmRows.map(renderItem)}

      {visible.length === 0 && (
        <Text role="status" px={4} py={2} fontSize="xs" color="ink.subtle">
          {emptyConversationLabel(tab, !!q)}
        </Text>
      )}
    </Flex>
  );
}

export default ChatChannels;
