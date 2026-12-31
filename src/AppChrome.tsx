import {
  Avatar,
  Badge,
  Box,
  Flex,
  Icon,
  IconButton,
  Input,
  InputGroup,
  InputLeftElement,
  Menu,
  MenuButton,
  MenuDivider,
  MenuItem,
  MenuList,
  Popover,
  PopoverBody,
  PopoverContent,
  PopoverTrigger,
  Text,
  Tooltip,
  VisuallyHidden,
  useDisclosure,
} from "@chakra-ui/react";
import { FocusEvent as ReactFocusEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject, useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { FiMoon, FiSun } from "react-icons/fi";
import {
  VscArrowLeft,
  VscCheck,
  VscChevronDown,
  VscFiles,
  VscOrganization,
  VscMail,
  VscSearch,
  VscSettingsGear,
  VscSignOut,
} from "react-icons/vsc";

import NotificationCenter from "./NotificationCenter";
import type { ChatNotificationTarget } from "./chatOverviewScope";
import {
  ChatOverview,
  Group,
  Me,
  Member,
  Workspace,
  WorkspaceDetail,
} from "./api";
import { groupChoices, workspaceChoices } from "./contextChoices";
import { shouldCloseSwitcherOnBlur, shouldRestoreSwitcherFocus } from "./switcherFocusBoundary";

export type ChromeProps = {
  me: Me;
  members: Member[];
  myId: number | undefined;
  activeGroupId: number | null;
  groupName: string | null;
  detail: WorkspaceDetail | null;
  groups: Group[];
  workspaces: Workspace[];
  onSelectGroup: (id: number) => void;
  onSelectWorkspace: (id: number) => void;
  onNewGroup: () => void;
  onNewWorkspace: (groupId: number) => void;
  /** Each row's own actions, built by the caller — the menus close over the
   *  handlers that actually mutate groups and workspaces. */
  renderGroupMenu: (g: Group) => ReactNode;
  renderWorkspaceMenu: (w: Workspace) => ReactNode;
  onSettings: () => void;
  onGroupInvitations?: () => void;
  colorMode: string;
  toggleColorMode: () => void;
  onLogout: () => void;
  onExit?: () => void;
  overview: ChatOverview | null;
  viewedChatKey: string | null;
  notifInApp: boolean;
  notificationScopeKey: string;
  onChatNavigate: (t: ChatNotificationTarget) => void;
};

/** Deterministic identity colour for a group, so the breadcrumb dot, the row
 *  chip and the sidebar all agree on what a group looks like. */
export function groupTint(id: number): string {
  return `hsl(${(id * 47) % 360}, 62%, 58%)`;
}

/** A group's initials on its own colour. */
export function GroupChip({
  label,
  id,
  size = 24,
}: {
  label: string;
  id: number;
  size?: number;
}) {
  const tint = groupTint(id);
  return (
    <Flex
      aria-hidden
      align="center"
      justify="center"
      boxSize={`${size}px`}
      borderRadius="sm"
      flexShrink={0}
      fontSize={`${Math.round(size * 0.4)}px`}
      fontWeight={700}
      sx={{
        background: `color-mix(in oklab, ${tint} 18%, transparent)`,
        color: tint,
      }}
    >
      {label.slice(0, 2).toUpperCase()}
    </Flex>
  );
}

const PRIMARY_CHOICE = "button[data-switch-choice]";

function plainChoiceKey(event: ReactKeyboardEvent) {
  return !event.defaultPrevented && !event.nativeEvent.isComposing &&
    !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

function navigateChoices(event: ReactKeyboardEvent<HTMLElement>, filter: RefObject<HTMLInputElement>) {
  if (!plainChoiceKey(event) || !(event.target instanceof HTMLButtonElement) ||
      !event.target.matches(PRIMARY_CHOICE)) return;
  const choices = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(PRIMARY_CHOICE));
  const current = choices.indexOf(event.target);
  if (current < 0) return;
  const next = event.key === "ArrowUp" ? current - 1
    : event.key === "ArrowDown" ? Math.min(current + 1, choices.length - 1)
    : event.key === "Home" ? 0
    : event.key === "End" ? choices.length - 1
    : null;
  if (next === null) return;
  event.preventDefault();
  event.stopPropagation();
  if (next < 0) filter.current?.focus();
  else choices[next]?.focus();
}


/** One keyboard boundary. Own explicit close restoration synchronously:
 * Chakra's default deferred focus-on-hide can otherwise refocus an old
 * trigger after somebody has already opened a different switcher. Native Tab
 * exits and intentional focus outside this switcher always win. */
function useSwitcherFocusBoundary(open: boolean, closeDisclosure: () => void) {
  const trigger = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const backwardsTab = useRef(false);
  const leaving = useRef(false);
  function resetExit() {
    backwardsTab.current = false;
    leaving.current = false;
  }
  useLayoutEffect(() => {
    if (!open) resetExit();
  }, [open]);

  const close = useCallback(() => {
    const button = trigger.current;
    const doc = button?.ownerDocument;
    const active = doc?.activeElement;
    const place = button && active === button ? "trigger"
      : active && content.current?.contains(active) ? "content"
      : !active || active === doc?.body || active === doc?.documentElement ? "none" : "outside";
    const available = !!button?.isConnected && !button.disabled &&
      button.getClientRects().length > 0 && !!doc?.hasFocus();
    const outside = leaving.current;
    resetExit();
    // Restore before hiding (and before another switcher or detail panel can
    // claim focus), never schedule a later unconditional focus operation.
    if (shouldRestoreSwitcherFocus(open, outside, place, available)) {
      button?.focus({ preventScroll: true });
    }
    closeDisclosure();
  }, [open, closeDisclosure]);

  function blur(from: "trigger" | "content", event: ReactFocusEvent<HTMLElement>) {
    const destination = event.relatedTarget;
    const to = trigger.current && destination === trigger.current ? "trigger"
      : destination instanceof Node && content.current?.contains(destination) ? "content" : "outside";
    const reverse = backwardsTab.current;
    backwardsTab.current = false;
    leaving.current = to === "outside";
    // Native focus is already changing: do not run explicit restoration on
    // either of our two Tab exits.
    if (shouldCloseSwitcherOnBlur(open, from, to, reverse)) closeDisclosure();
  }

  return {
    close,
    trigger: {
      ref: trigger,
      onFocus: resetExit,
      onPointerDown: resetExit,
      onBlur: (event: ReactFocusEvent<HTMLElement>) => blur("trigger", event),
    },
    content: {
      ref: content,
      onFocus: resetExit,
      onPointerDown: resetExit,
      onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
        leaving.current = false;
        backwardsTab.current = event.key === "Tab" && event.shiftKey &&
          !event.defaultPrevented && !event.nativeEvent.isComposing &&
          !event.altKey && !event.ctrlKey && !event.metaKey;
      },
      onBlur: (event: ReactFocusEvent<HTMLElement>) => blur("content", event),
      // The closed motion child must have no native tab stops.
      style: open ? undefined : { display: "none" },
      "aria-hidden": open ? undefined : true,
    },
  };
}

/** An organization is not a room. Only the current authorized spaces appear
 * here; switching one in Chat selects that conversation, never its files. */
export function SpaceSwitcher({
  activeGroupId, groupName, members, myId, groups, workspaces,
  onSelectGroup, onNewGroup, renderGroupMenu,
}: ChromeProps) {
  const groupPop = useDisclosure();
  const focusBoundary = useSwitcherFocusBoundary(groupPop.isOpen, groupPop.onClose);
  const groupFilter = useRef<HTMLInputElement>(null);
  const groupRows = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const visibleGroups = groupChoices(groups, workspaces, members, myId, query);

  return (
      <Popover
        placement="right-start"
        isOpen={groupPop.isOpen}
        initialFocusRef={groupFilter}
        onOpen={() => {
          setQuery("");
          groupPop.onOpen();
        }}
        returnFocusOnClose={false}
        onClose={focusBoundary.close}
      >
        <PopoverTrigger>
          <Flex as="button" type="button" {...focusBoundary.trigger} w="42px" minH="44px"
            flexDirection="column" align="center" justify="center" gap={0.5}
            aria-label="Switch space" aria-description={groupName ? `Current space: ${groupName}` : undefined}
            title={groupName ? `Switch space: ${groupName}` : "Switch space"}
            borderRadius="md" bg={groupPop.isOpen ? "surface.active" : undefined}
            _hover={{ bg: "surface.hover" }}
            _focusVisible={{ outline: "2px solid", outlineColor: "accent.base", outlineOffset: "-2px" }}>
            {groupName && activeGroupId != null
              ? <GroupChip label={groupName} id={activeGroupId} size={23} />
              : <Icon as={VscOrganization} boxSize="19px" color="ink.muted" />}
            <Text fontSize="10px" color="ink.muted" lineHeight="1.1">Spaces</Text>
          </Flex>
        </PopoverTrigger>
        <PopoverContent
          {...focusBoundary.content}
          aria-label="Choose a space"
          w="min(292px, calc(100vw - 60px))"
          maxH="min(68vh, 520px)"
        >
          <PopoverBody p={1} minH="148px" overflowY="auto">
            <Flex align="center" justify="space-between" px={2} pt={1.5} pb={1}>
              <Text textStyle="eyebrow">Spaces</Text>
              <Text
                as="button"
                fontSize="10.5px"
                fontWeight={600}
                color="accent.base"
                onClick={() => {
                  focusBoundary.close();
                  onNewGroup();
                }}
              >
                + New group
              </Text>
            </Flex>
            <SwitchFilter
              inputRef={groupFilter}
              choicesRef={groupRows}
              onUnique={groupPop.isOpen && query.trim() && visibleGroups.length === 1 ? () => {
                // Only the currently visible match can be selected.
                onSelectGroup(visibleGroups[0].group.id);
                focusBoundary.close();
              } : undefined}
              label="Filter spaces"
              query={query}
              onChange={setQuery}
            />
            <Box ref={groupRows} onKeyDown={(event) => navigateChoices(event, groupFilter)}>
              {visibleGroups.map(({ group: g, label, detail: summary }) => {
                const active = g.id === activeGroupId;
                return (
                  <SwitchRow
                    key={g.id}
                    active={active}
                    leading={<GroupChip label={label} id={g.id} size={20} />}
                    title={label}
                    sub={summary}
                    menu={renderGroupMenu(g)}
                    onClick={() => {
                      onSelectGroup(g.id);
                      focusBoundary.close();
                    }}
                  />
                );
              })}
              {visibleGroups.length === 0 && (
                <SwitchEmpty
                  text={
                    query.trim()
                      ? "No matching spaces. Try another name."
                      : "No spaces available."
                  }
                />
              )}
            </Box>
          </PopoverBody>
        </PopoverContent>
      </Popover>
  );
}

/** Projects are files in one space, not chat channels or organizations. */
export function ProjectSwitcher({
  activeGroupId, groupName, detail, workspaces, onSelectWorkspace, onNewWorkspace,
  renderWorkspaceMenu,
}: ChromeProps) {
  const wsPop = useDisclosure();
  const focusBoundary = useSwitcherFocusBoundary(wsPop.isOpen, wsPop.onClose);
  const wsFilter = useRef<HTMLInputElement>(null);
  const wsRows = useRef<HTMLDivElement>(null);
  const priorGroup = useRef(activeGroupId);
  const [query, setQuery] = useState("");
  const groupWs = workspaceChoices(workspaces, activeGroupId, query);
  useLayoutEffect(() => {
    // A project filter belongs to a single space visit. Do not carry an
    // open search into a different space when its scope changes.
    if (priorGroup.current !== activeGroupId) {
      priorGroup.current = activeGroupId;
      focusBoundary.close();
      setQuery("");
    }
  }, [activeGroupId, focusBoundary.close]);

  return (
      <Popover
        placement="bottom-start"
        isOpen={wsPop.isOpen}
        initialFocusRef={wsFilter}
        onOpen={() => {
          setQuery("");
          wsPop.onOpen();
        }}
        returnFocusOnClose={false}
        onClose={focusBoundary.close}
      >
        <PopoverTrigger>
          <Flex
            as="button"
            type="button"
            {...focusBoundary.trigger}
            align="center"
            gap={1.5}
            flex={1}
            minW={0}
            h="28px"
            px={1.5}
            borderRadius="md"
            textAlign="left"
            color="ink.base"
            disabled={activeGroupId == null}
            _disabled={{ opacity: 0.55, cursor: "not-allowed" }}
            aria-label="Switch project"
            aria-description={detail ? `Current project: ${detail.workspace.name}` : undefined}
            bg={wsPop.isOpen ? "surface.active" : undefined}
            _hover={{
              bg: wsPop.isOpen ? "surface.active" : "surface.hover",
            }}
          >
            <Icon
              as={VscFiles}
              boxSize="13px"
              color="brand.400"
              flexShrink={0}
            />
            <Text
              fontSize="12.5px"
              fontWeight={600}
              letterSpacing="-0.01em"
              isTruncated
              flex={1}
              minW={0}
            >
              {detail?.workspace.name ?? "Choose a project"}
            </Text>
            <Icon
              as={VscChevronDown}
              boxSize="11px"
              color="ink.subtle"
              flexShrink={0}
              transform={wsPop.isOpen ? "rotate(180deg)" : "none"}
              transition="transform 0.18s var(--cx-ease-soft)"
            />
          </Flex>
        </PopoverTrigger>
        <PopoverContent
          {...focusBoundary.content}
          aria-label="Choose a project"
          w="min(292px, calc(100vw - 16px))"
          maxH="min(68vh, 520px)"
        >
          <PopoverBody p={1} minH="148px" overflowY="auto">
            <Flex align="center" justify="space-between" px={2} pt={1.5} pb={1}>
              <Text textStyle="eyebrow">
                Projects{groupName ? ` · ${groupName}` : ""}
              </Text>
              <Text
                as="button"
                fontSize="10.5px"
                fontWeight={600}
                color="accent.base"
                onClick={() => {
                  focusBoundary.close();
                  if (activeGroupId != null) onNewWorkspace(activeGroupId);
                }}
              >
                + New project
              </Text>
            </Flex>
            <SwitchFilter
              inputRef={wsFilter}
              choicesRef={wsRows}
              onUnique={wsPop.isOpen && priorGroup.current === activeGroupId && query.trim() && groupWs.visible.length === 1 ? () => {
                onSelectWorkspace(groupWs.visible[0].id);
                focusBoundary.close();
              } : undefined}
              label="Filter projects"
              query={query}
              onChange={setQuery}
            />
            <Box ref={wsRows} onKeyDown={(event) => navigateChoices(event, wsFilter)}>
              {groupWs.visible.map((w) => {
                const active = w.id === detail?.workspace.id;
                return (
                  <SwitchRow
                    key={w.id}
                    active={active}
                    leading={
                      <Icon
                        as={VscFiles}
                        boxSize="14px"
                        color={active ? "brand.400" : "ink.subtle"}
                        flexShrink={0}
                      />
                    }
                    title={w.name}
                    sub={
                      active && detail
                        ? `${detail.files.length} ${detail.files.length === 1 ? "file" : "files"}`
                        : undefined
                    }
                    menu={renderWorkspaceMenu(w)}
                    onClick={() => {
                      onSelectWorkspace(w.id);
                      focusBoundary.close();
                    }}
                  />
                );
              })}
              {groupWs.visible.length === 0 && (
                <SwitchEmpty
                  text={
                    groupWs.total
                      ? "No matching projects in this space."
                      : "No projects in this space yet."
                  }
                />
              )}
            </Box>
          </PopoverBody>
        </PopoverContent>
      </Popover>
  );
}

function SwitchFilter({
  inputRef,
  choicesRef,
  onUnique,
  label,
  query,
  onChange,
}: {
  inputRef: RefObject<HTMLInputElement>;
  choicesRef: RefObject<HTMLDivElement>;
  onUnique?: () => void;
  label: string;
  query: string;
  onChange: (value: string) => void;
}) {
  const helpId = useId();
  return (
    <InputGroup size="sm" my={1} px={1}>
      <VisuallyHidden id={helpId}>
        Up and Down arrow keys focus visible choices. Enter selects a single matching filtered choice.
      </VisuallyHidden>
      <InputLeftElement pointerEvents="none" left={1}>
        <Icon as={VscSearch} color="ink.subtle" aria-hidden />
      </InputLeftElement>
      <Input
        ref={inputRef}
        type="search"
        aria-label={label}
        aria-describedby={helpId}
        placeholder={label}
        autoComplete="off"
        value={query}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(event) => {
          if (!plainChoiceKey(event)) return;
          if (event.key === "Enter" && onUnique) {
            event.preventDefault();
            event.stopPropagation();
            onUnique();
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            const rows = choicesRef.current?.querySelectorAll<HTMLButtonElement>(PRIMARY_CHOICE);
            const target = rows?.[event.key === "ArrowDown" ? 0 : rows.length - 1];
            if (!target) return;
            event.preventDefault();
            event.stopPropagation();
            target.focus();
          }
        }}
      />
    </InputGroup>
  );
}

function SwitchEmpty({ text }: { text: string }) {
  return (
    <Text role="status" color="ink.subtle" fontSize="xs" px={2} py={3}>
      {text}
    </Text>
  );
}

/** A row in the switcher: identity, what it holds, and its own action menu. */
function SwitchRow({
  active,
  leading,
  title,
  sub,
  menu,
  onClick,
}: {
  active: boolean;
  leading: ReactNode;
  title: string;
  sub?: string;
  menu: ReactNode;
  onClick: () => void;
}) {
  return (
    <Flex
      align="center"
      pr={1}
      borderRadius="md"
      bg={active ? "accent.tint" : undefined}
    >
      <Flex
        as="button"
        type="button"
        data-switch-choice=""
        aria-current={active ? "true" : undefined}
        align="center"
        flex={1}
        minW={0}
        gap={2}
        px={1.5}
        py={1.5}
        minH="36px"
        textAlign="left"
        borderRadius="md"
        _hover={{ bg: "surface.hover" }}
        _focusVisible={{
          outline: "2px solid",
          outlineColor: "accent.base",
          outlineOffset: "-2px",
        }}
        onClick={onClick}
      >
        {leading}
        <Box flex={1} minW={0}>
          <Text
            fontSize="12.5px"
            fontWeight={active ? 600 : 500}
            color={active ? "ink.base" : "ink.muted"}
            isTruncated
          >
            {title}
          </Text>
          {sub && (
            <Text fontSize="11px" color="ink.subtle" overflowWrap="anywhere">
              {sub}
            </Text>
          )}
        </Box>
        {active && (
          <Icon as={VscCheck} color="brand.400" boxSize="13px" flexShrink={0} />
        )}
      </Flex>
      {menu}
    </Flex>
  );
}

/** The rail's bottom cluster: everything that is about you rather than the
 *  file in front of you. Stays reachable when the side panel is collapsed. */
export function RailActions({
  me,
  members,
  onSettings,
  onGroupInvitations,
  colorMode,
  toggleColorMode,
  onLogout,
  onExit,
  overview,
  viewedChatKey,
  notifInApp,
  notificationScopeKey,
  onChatNavigate,
}: ChromeProps) {
  return (
    <Flex direction="column" align="center" gap={1} pt={1.5}>
      {notifInApp && (
        <NotificationCenter
          key={notificationScopeKey}
          overview={overview}
          members={members}
          me={me}
          viewingKey={viewedChatKey}
          onNavigate={onChatNavigate}
        />
      )}

      {onGroupInvitations && (
        <Tooltip label="Group invitations" placement="right" openDelay={400}>
          <IconButton aria-label="Group invitations" icon={<VscMail />} variant="ghost" size="sm"
            color="ink.muted" _hover={{ bg: "surface.hover", color: "ink.base" }} onClick={onGroupInvitations} />
        </Tooltip>
      )}

      <Tooltip label={`${colorMode === "dark" ? "Light" : "Dark"} appearance`} placement="right" openDelay={400}>
        <IconButton
          aria-label="Toggle appearance"
          icon={colorMode === "dark" ? <FiSun /> : <FiMoon />}
          variant="ghost"
          size="sm"
          color="ink.muted"
          _hover={{ bg: "surface.hover", color: "ink.base" }}
          onClick={toggleColorMode}
        />
      </Tooltip>

      {onExit && (
        <Tooltip label="Owner console" placement="right" openDelay={400}>
          <IconButton
            aria-label="Owner console"
            icon={<VscArrowLeft />}
            variant="ghost"
            size="sm"
            color="ink.muted"
            _hover={{ bg: "surface.hover", color: "ink.base" }}
            onClick={onExit}
          />
        </Tooltip>
      )}

      <Menu placement="right-end">
        <MenuButton
          as={IconButton}
          aria-label="Account"
          size="sm"
          variant="ghost"
          icon={
            <Avatar
              size="sm"
              name={me.name || me.email}
              src={undefined}
              bg="brand.600"
              color="white"
              fontWeight={700}
              fontSize="12px"
            />
          }
          sx={{
            borderRadius: "full",
            "&:hover": { transform: "scale(1.06)" },
            transition: "transform 0.16s var(--cx-ease-spring)",
          }}
        />
        <MenuList minW="240px">
          <Flex px={3} py={2} gap={3} align="center">
            <Avatar
              size="sm"
              name={me.name || me.email}
              bg="brand.600"
              color="white"
            />
            <Box minW={0} flex={1}>
              <Flex align="center" gap={2}>
                <Text
                  fontSize="sm"
                  fontWeight={600}
                  color="ink.base"
                  isTruncated
                >
                  {me.name || me.email}
                </Text>
                {(me.role === "root" || me.role === "admin") && (
                  <Badge colorScheme="brand" variant="subtle" fontSize="0.6rem">
                    {me.role === "root" ? "owner" : "admin"}
                  </Badge>
                )}
              </Flex>
              {me.name && (
                <Text fontSize="xs" color="ink.subtle" isTruncated>
                  {me.email}
                </Text>
              )}
            </Box>
          </Flex>
          <MenuDivider />
          <MenuItem
            icon={<Icon as={VscSettingsGear} fontSize="15px" />}
            onClick={onSettings}
          >
            Settings
          </MenuItem>
          <MenuItem
            icon={
              <Icon as={colorMode === "dark" ? FiSun : FiMoon} fontSize="15px" />
            }
            onClick={toggleColorMode}
          >
            {colorMode === "dark" ? "Light mode" : "Dark mode"}
          </MenuItem>
          <MenuDivider />
          <MenuItem
            color="state.bad"
            _hover={{ bg: "state.badTint", color: "state.bad" }}
            _focus={{ bg: "state.badTint", color: "state.bad" }}
            icon={<Icon as={VscSignOut} fontSize="15px" />}
            onClick={onLogout}
          >
            Sign out
          </MenuItem>
        </MenuList>
      </Menu>
    </Flex>
  );
}
