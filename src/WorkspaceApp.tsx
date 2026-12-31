import { BRAND } from "./brand.ts";
import {
  AlertDialog,
  AlertDialogBody,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogOverlay,
  Box,
  Button,
  Center,
  Flex,
  HStack,
  Icon,
  IconButton,
  Input,
  Menu,
  MenuButton,
  MenuDivider,
  MenuItem,
  MenuList,
  Modal, ModalOverlay, ModalContent, ModalHeader, ModalBody, ModalFooter, ModalCloseButton,
  Select,
  Text,
  Tooltip,
  useColorMode,
  useToast,
} from "@chakra-ui/react";
import {
  MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { FiMoon, FiSun } from "react-icons/fi";
import {
  VscAccount,
  VscAdd,
  VscArrowLeft,
  VscBell,
  VscCheck,
  VscChevronDown,
  VscChevronRight,
  VscClose,
  VscCloudDownload,
  VscCloudUpload,
  VscCollapseAll,
  VscComment,
  VscEdit,
  VscEllipsis,
  VscFiles,
  VscFoldDown,
  VscFolderOpened,
  VscGlobe,
  VscLayoutSidebarLeft,
  VscLink,
  VscMail,
  VscNewFile,
  VscNewFolder,
  VscOrganization,
  VscRefresh,
  VscSearch,
  VscSettingsGear,
  VscSignOut,
  VscSplitHorizontal,
  VscTrash,
} from "react-icons/vsc";
import useLocalStorageState from "use-local-storage-state";

import NewGroupDialog from "./NewGroupDialog";
import NewProjectDialog from "./NewProjectDialog";
import { sameProjectScope, type ProjectCreationScope } from "./projectCreationClient";
import type { CreationScope } from "./groupCreationClient";
import ActivityBar, { Section, groupLabel } from "./ActivityBar";
import ChatChannels, { ChatTarget } from "./ChatChannels";
import { overviewThreads, viewedOverviewKey, ChatNotificationTarget } from "./chatOverviewScope";
import { advanceVisibleRead, chatAccessLost, resolvedChatTarget } from "./chatSessionScope";
import { ChatDraftBank, type DraftContext } from "./chatDraftBank";
import {
  ConversationAlertModes,
  conversationAlertModeTightened,
  effectiveConversationAlertMode,
  type ConversationAlertMode,
} from "./conversationAlertMutes";
import { openingReadBoundary } from "./chatOpeningAnchor";
import { useScopedChatOverview } from "./useScopedChatOverview";
import ChatView, {
  ChatPrefs,
  DEFAULT_PREFS,
  WALLPAPERS,
  WallpaperId,
} from "./ChatView";
import CommandPalette, { PaletteItem } from "./CommandPalette";
import { ConfirmModal, PromptModal } from "./Dialogs";
import { useDesktopNotificationOptIn } from "./DesktopNotificationPreference";
import {
  advanceNotificationWatermark, appInBackground, browserNotificationPermission,
  notificationMention, shouldDeliverDesktop, showPrivateDesktopAlert,
} from "./desktopNotifications";
import EditorPane from "./EditorPane";
import FileTree, {
  ClipboardState,
  FileTreeHandle,
  allFolderPaths,
} from "./FileTree";
import Loader from "./Loader";
import GroupMembershipDialog from "./GroupMembershipDialog";
import WorkspaceOwnerDialog from "./WorkspaceOwnerDialog";
import type { WorkspaceOwnerScope } from "./workspaceOwnerClient";
import { GroupInvitationsPanel } from "./GroupInvitationsPanel";
import { resolvedInvitationInbox, sameInvitationInbox, type GroupInvitationInboxScope } from "./groupInviteRequests";
import { MembershipScope, removeMembershipGroup, updateMembershipGroup } from "./groupMembershipClient";
import Logo from "./Logo";
import { DEFAULT_NOTIF_PREFS, NotifPrefs } from "./Settings";
import Settings from "./Settings";
import * as api from "./api";
import { FileRow, Group, Me, OrgData, Workspace, WorkspaceDetail } from "./api";
import { ChromeProps, ProjectSwitcher, RailActions, SpaceSwitcher } from "./AppChrome";
import { fileIcon } from "./fileIcon";
import { playNotifSound } from "./notifSound";
import { PanelHeader, PanelIconButton } from "./ui";
import { visibleWorkspace, WorkspaceReads, type WorkspaceReadProblem } from "./workspaceReads";
import StableResourceLinks, { useFileLinkIntent } from "./StableResourceLinks";
import type { FileLinkContext, FileLocation, LocatedWorkspace } from "./fileLinkResolver";
import { workspacePaneVisibility } from "./workspacePaneVisibility";

type Props = {
  me: Me;
  orgId?: number; // set when the owner is browsing a specific org
  initialWorkspaceId?: number; // owner cross-org merge/move destination
  fileClipboard?: ClipboardState;
  onFileClipboardChange?: (clipboard: ClipboardState) => void;
  onExit?: () => void; // back to the owner console
  initialFileLink?: string; // explicit root organization handoff; resolve again there
  onNavigateOrg?: (orgId: number, workspaceId: number, fileLink?: string) => void; // owner cross-org merge/move
  onLogout: () => void;
  onUpdated?: () => void; // refresh `me` after a profile/2FA change
};

type PromptCfg = {
  title: string;
  label?: string;
  initial?: string;
  cta?: string;
  onSubmit: (v: string) => void;
};
type ConfirmCfg = {
  title: string;
  body: string;
  cta?: string;
  onConfirm: () => void;
};

// An editor group holds a set of open file ids and which one is active. There
// are one or two groups (split view). Files are stored by id and resolved to
// rows at render time, so a rename/move updates tabs automatically.
type GroupState = { fileIds: number[]; activeId: number | null };
const EMPTY_GROUPS: GroupState[] = [{ fileIds: [], activeId: null }];
const COMPACT_WORKSPACE = "(max-width: 700px)";

// A path that doesn't collide with `existing`: "a.txt" → "a (1).txt" → "a (2).txt".
function freePath(existing: Set<string>, path: string): string {
  if (!existing.has(path)) return path;
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  const ext = dot > slash && dot >= 0 ? path.slice(dot) : "";
  const stem = ext ? path.slice(0, dot) : path;
  let n = 1;
  while (existing.has(`${stem} (${n})${ext}`)) n++;
  return `${stem} (${n})${ext}`;
}

function pruneGroups(gs: GroupState[], exist: Set<number>): GroupState[] {
  const mapped = gs.map((g) => {
    const ids = g.fileIds.filter((id) => exist.has(id));
    const activeId =
      g.activeId != null && ids.includes(g.activeId)
        ? g.activeId
        : (ids[ids.length - 1] ?? null);
    return { fileIds: ids, activeId };
  });
  const pruned = mapped.filter((g) => g.fileIds.length > 0);
  return pruned.length ? pruned : [{ fileIds: [], activeId: null }];
}

// Remount the organization visit when either the viewer or requested org changes.
// A late A response must never populate B, including a subsequent visit to A.
function WorkspaceApp(props: Props) {
  return <WorkspaceOrgVisit key={JSON.stringify([props.me.email, props.me.role, props.orgId ?? null])} {...props} />;
}

type OrgReadProblem = "unavailable" | "denied";

function WorkspaceOrgVisit(props: Props) {
  const [problem, setProblem] = useState<OrgReadProblem | null>(null);
  const { colorMode, toggleColorMode } = useColorMode();
  if (!problem) return <WorkspaceContents {...props} onOrgReadProblem={setProblem} />;
  // The previous contents and their subscriptions are unmounted. Retry starts a
  // new visit, rather than resurrecting the denied org's panels or file cache.
  return (
    <Flex direction="column" h="100vh" bg="surface.bg" color="ink.base">
      <TopStrip onLogout={props.onLogout} onExit={props.onExit}
        colorMode={colorMode} toggleColorMode={toggleColorMode} />
      <Center as="main" flex={1} flexDirection="column" gap={3} px={6} textAlign="center">
        <Box role="alert">
          <Text as="h1" fontSize="lg" fontWeight="semibold">
            {problem === "denied" ? "Workspace access unavailable" : "Couldn’t load your workspace"}
          </Text>
          <Text fontSize="sm" color="ink.muted">
            {problem === "denied" ? "Check that you’re signed in with the right account." : "Check your connection, then try again."}
          </Text>
        </Box>
        <Button onClick={() => setProblem(null)}>Retry</Button>
      </Center>
    </Flex>
  );
}

function WorkspaceContents({ onOrgReadProblem, me, orgId, initialWorkspaceId, initialFileLink, fileClipboard: externalClipboard, onFileClipboardChange, onExit, onNavigateOrg, onLogout, onUpdated }: Props & { onOrgReadProblem: (issue: OrgReadProblem) => void }) {
  const toast = useToast();
  const { colorMode, toggleColorMode } = useColorMode();
  const [org, setOrg] = useState<OrgData | null>(null);
  const [chatDrafts] = useState(() => new ChatDraftBank());
  const [alertModes] = useState(() => new ConversationAlertModes());
  const [, refreshAlertModes] = useState(0);
  const logoutWithDraftPurge = useCallback(() => {
    chatDrafts.purge();
    alertModes.clearChoices();
    refreshAlertModes(version => version + 1);
    onLogout();
  }, [chatDrafts, alertModes, onLogout]);
  useLayoutEffect(() => () => chatDrafts.dispose(), [chatDrafts]);
  const [workspaceVisit, setWorkspaceVisit] = useState(
    () => new WorkspaceReads(null),
  );
  const activeWsId = workspaceVisit.workspaceId;
  const latestVisit = useRef(workspaceVisit);
  const visitMounted = useRef(false);
  useLayoutEffect(() => {
    visitMounted.current = true;
    return () => {
      visitMounted.current = false;
    };
  }, []);
  const setActiveWsId = useCallback(
    (next: number | null | ((id: number | null) => number | null)) => {
      if (!visitMounted.current) return;
      const current = latestVisit.current;
      const id = typeof next === "function" ? next(current.workspaceId) : next;
      if (id === current.workspaceId) return;
      // Invalidate immediately, not after the render/effect. Even rapid A→B→A
      // navigation must never accept a response from the first visit to A.
      latestVisit.current = new WorkspaceReads(id);
      setWorkspaceVisit(latestVisit.current);
    },
    [],
  );
  const [activeGroupId, setActiveGroupId] = useState<number | null>(null);
  // Until the first explicit chat choice, open the current project's space.
  // Once chosen, a conversation must not follow Explorer or roster refreshes.
  // null is a revoked selection: do not silently send into another space.
  const [chatSpace, setChatSpace] = useState<number | null | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<{
    visit: WorkspaceReads;
    detail: WorkspaceDetail;
  } | null>(null);
  const ws = visibleWorkspace(snapshot, workspaceVisit);
  const [fileReadProblem, setFileReadProblem] = useState<{
    visit: WorkspaceReads; kind: WorkspaceReadProblem;
  } | null>(null);
  const fileProblem = fileReadProblem?.visit === workspaceVisit ? fileReadProblem.kind : null;
  const [groups, setGroups] = useState<GroupState[]>(EMPTY_GROUPS);
  const [focused, setFocused] = useState(0);
  const [sectionStored, setSection] = useLocalStorageState<Section>(
    "cortex-section",
    { defaultValue: "explorer" },
  );
  const section: Section =
    sectionStored === "chat" || sectionStored === "explorer"
      ? sectionStored
      : "explorer";
  const [chatTarget, setChatTarget] = useState<ChatTarget>({ kind: "group" });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  // Compact navigation is ephemeral. Never use it as the persisted desktop
  // sidebar width or collapse preference, and never mount chat behind its list.
  const [compact, setCompact] = useState(() => window.matchMedia(COMPACT_WORKSPACE).matches);
  const [mobilePane, setMobilePane] = useState<"list" | "detail">("list");
  const { detailVisible, listVisible } = workspacePaneVisibility(compact, mobilePane, settingsOpen, sidebarCollapsed);
  const navRef = useRef<HTMLElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const pendingPaneFocus = useRef<"list" | "detail" | null>(null);
  useLayoutEffect(() => {
    const query = window.matchMedia(COMPACT_WORKSPACE);
    const changed = () => {
      // A resize must not tear down a desktop conversation or an open editor.
      if (query.matches) setMobilePane("detail");
      pendingPaneFocus.current = null;
      setCompact(query.matches);
    };
    if (query.matches !== compact) changed();
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, [compact]);
  const showMobileDetail = useCallback(() => {
    if (!compact) return;
    pendingPaneFocus.current = "detail";
    setMobilePane("detail");
  }, [compact]);
  const showMobileList = useCallback(() => {
    if (!compact) return;
    pendingPaneFocus.current = "list";
    setSettingsOpen(false);
    setMobilePane("list");
  }, [compact]);
  const toggleSidebar = useCallback(() => {
    if (!compact) setSidebarCollapsed((c) => !c);
    else if (detailVisible) showMobileList();
    else showMobileDetail();
  }, [compact, detailVisible, showMobileDetail, showMobileList]);
  useLayoutEffect(() => {
    const dest = pendingPaneFocus.current;
    pendingPaneFocus.current = null;
    if (!compact) return;
    if (dest === "detail") backRef.current?.focus();
    if (dest === "list") navRef.current?.focus();
  }, [compact, detailVisible]);
  const [palette, setPalette] = useState<
    null | "files" | "commands" | "all"
  >(null);
  const [sidebarW, setSidebarW] = useLocalStorageState<number>(
    "cortex-sidebar-w",
    { defaultValue: 260 },
  );
  // Per-workspace open history, newest first — what the empty editor offers
  // back to you.
  const [recents, setRecents] = useLocalStorageState<Record<number, number[]>>(
    "cortex-recent-files",
    { defaultValue: {} },
  );
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [prompt, setPrompt] = useState<PromptCfg | null>(null);
  const [confirm, setConfirm] = useState<ConfirmCfg | null>(null);
  // Clipboard belongs to the shell, not the tree: switching workspaces must
  // not turn Cut + Paste into a rename inside the old workspace. The owner
  // carries it across the org browser/console as well for cross-org transfers.
  const [localClipboard, setLocalClipboard] = useState<ClipboardState>(null);
  const fileClipboard = externalClipboard === undefined ? localClipboard : externalClipboard;
  const setFileClipboard = onFileClipboardChange ?? setLocalClipboard;
  const membershipClipboard = useRef(fileClipboard);
  membershipClipboard.current = fileClipboard;
  const [workspaceAction, setWorkspaceAction] = useState<{
    kind: "merge" | "group";
    source: Workspace;
    targetId: number;
    options: { id: number; label: string; orgId: number; groupId: number }[];
  } | null>(null);
  // New-group dialog (name + visibility layer) and group-members dialog.
  const [groupDraft, setGroupDraft] = useState<CreationScope | null>(null);
  const [projectDraft, setProjectDraft] = useState<ProjectCreationScope | null>(null);
  const [ownerVisit, setOwnerVisit] = useState<WorkspaceOwnerScope | null>(null);
  const [membershipVisit, setMembershipVisit] = useState<{ group: Group; scope: MembershipScope } | null>(null);
  const [invitationInbox, setInvitationInbox] = useState<{ scope: GroupInvitationInboxScope; incarnation: number } | null>(null);
  const invitationIncarnation = useRef(0);
  const orgReadEpoch = useRef(0);
  // Unread tracking: poll the latest message id per thread and compare against
  // per-thread "last read" markers (persisted). A thread the user is actively
  // viewing is marked read automatically.
  const resolvedOrg = org?.org?.id ?? null;
  const overviewMember = org?.members.find(m => m.email === me.email);
  const invitationScope = resolvedInvitationInbox(me, org, orgId);
  // The root account is unique and is not necessarily in a browsed org's
  // roster. Ordinary members need a resolved roster identity before polling.
  // Use IDs, rather than storing email addresses in localStorage keys.
  useLayoutEffect(() => {
    setChatSpace(undefined);
    setMembershipVisit(null);
    setOwnerVisit(null);
    setGroupDraft(null);
    setProjectDraft(null);
    invitationIncarnation.current++;
    setInvitationInbox(null);
  }, [orgId, resolvedOrg, me.email, me.role, overviewMember?.id]);
  useLayoutEffect(() => {
    if (ownerVisit && (!org?.groups.some(g => g.id === ownerVisit.groupId && g.scope !== "personal") ||
        !org.workspaces.some(w => w.id === ownerVisit.workspaceId && w.group_id === ownerVisit.groupId))) {
      setOwnerVisit(null);
    }
  }, [ownerVisit, org]);
  useLayoutEffect(() => {
    if (projectDraft && !sameProjectScope(projectDraft, org)) setProjectDraft(null);
  }, [projectDraft, org]);
  const overviewViewer = me.role === "root" ? "root" : overviewMember ? `user:${overviewMember.id}` : "unresolved";
  const overviewOrg =
    (me.role === "root" || overviewMember) &&
    (orgId == null || orgId === resolvedOrg)
      ? resolvedOrg
      : null;
  const draftContext = useMemo<DraftContext | null>(() =>
    overviewOrg != null && overviewViewer !== "unresolved"
      ? { viewer: overviewViewer, orgId: overviewOrg, account: JSON.stringify([me.email, me.role]) }
      : null,
    [overviewOrg, overviewViewer, me.email, me.role]);
  useLayoutEffect(() => {
    // The accepted organization roster is the current navigation scope.
    // The bank also waits for a successful chat read before restoring text.
    chatDrafts.reconcile(draftContext, target => target.kind === "group"
      ? !!org?.groups.some(g => g.id === target.id && g.org_id === draftContext?.orgId)
      : !!org?.members.some(m => m.id === target.id));
  }, [chatDrafts, draftContext, org]);
  const links = useFileLinkIntent(true, initialFileLink);
  const linkWorkspace = org?.workspaces.find(w => w.id === activeWsId);
  const linkGroupId = linkWorkspace?.group_id ?? (org?.groups.some(g => g.id === activeGroupId) ? activeGroupId : null);
  const selectedLinkGroup = activeGroupId ?? linkGroupId;
  const linkOrgEpoch = orgReadEpoch.current;
  const linkContext = useMemo<FileLinkContext | null>(() => {
    if (overviewOrg == null || overviewViewer === "unresolved" ||
        (me.role !== "root" && me.role !== "admin" && me.role !== "user")) return null;
    return {
      viewer: me.role === "root" ? `root:${me.email}` : overviewViewer, role: me.role, orgId: overviewOrg,
      groupId: linkGroupId, workspaceId: linkWorkspace?.id ?? null,
    };
  }, [overviewOrg, overviewViewer, me.role, me.email, linkGroupId, linkWorkspace?.id,
    selectedLinkGroup, workspaceVisit, linkOrgEpoch]);
  const liveLinkContext = useRef(linkContext);
  liveLinkContext.current = linkContext;
  const priorLinkContext = useRef<FileLinkContext | null>(null);
  useLayoutEffect(() => {
    if (priorLinkContext.current && priorLinkContext.current !== linkContext) links.close();
    priorLinkContext.current = linkContext;
  }, [linkContext, links.close]);
  const linkScopeCurrent = useCallback(() => !!linkContext && liveLinkContext.current === linkContext &&
    visitMounted.current && latestVisit.current === workspaceVisit && orgReadEpoch.current === linkOrgEpoch,
    [linkContext, workspaceVisit, linkOrgEpoch]);
  const {
    overview,
    setRead,
    readRef,
    scope: notificationScope,
    storageKey: notificationScopeKey,
  } = useScopedChatOverview(overviewViewer, overviewOrg, orgId, api.getChatOverview, org?.groups ?? [], org?.members ?? []);
  // Per-conversation transient alerts may be narrowed for this exact account
  // and organization visit. No identifiers or preferences go to storage.
  const alertModeVisit = useMemo(() =>
    overviewOrg != null && overviewViewer !== "unresolved" ? {} : null,
    [overviewViewer, overviewOrg, me.email, me.role]);
  const alertModeAvailable = useMemo(() => {
    const keys = new Set<string>();
    if (!alertModeVisit || !overview || !org) return keys;
    // Accepted overview includes every admitted group, even an empty one.
    for (const summary of overview.gss) keys.add(`g:${summary.group_id}`);
    // Empty DMs have no summary yet; the current roster is the admission
    // projection, while ChatView itself requires a successful scoped read.
    for (const member of org.members) if (member.email !== me.email) keys.add(`dm:${member.id}`);
    return keys;
  }, [alertModeVisit, overview, org, me.email]);
  useLayoutEffect(() => {
    if (alertModes.reconcile(alertModeVisit, alertModeAvailable)) refreshAlertModes(version => version + 1);
  }, [alertModes, alertModeVisit, alertModeAvailable]);

  // Chat appearance prefs (wallpaper / font size / enter-to-send) — owned here
  // so the sidebar wallpaper picker and the chat pane share one source of truth.
  const [rawChatPrefs, setRawChatPrefs] = useLocalStorageState<ChatPrefs>(
    "cortex-chat-prefs",
    {
      defaultValue: DEFAULT_PREFS,
    },
  );
  const chatPrefs: ChatPrefs = {
    ...DEFAULT_PREFS,
    ...rawChatPrefs,
    wallpaper: WALLPAPERS[rawChatPrefs.wallpaper]
      ? rawChatPrefs.wallpaper
      : DEFAULT_PREFS.wallpaper,
  };
  // Desktop opt-in is independent of legacy, browser-wide notification prefs.
  const desktopNotificationScope = overviewMember && overviewOrg != null
    ? notificationScopeKey
    : undefined;
  const [desktopEnabled] = useDesktopNotificationOptIn(desktopNotificationScope);
  // Notification preferences (mode + sound / in-app toggles).
  const [rawNotifPrefs] = useLocalStorageState<NotifPrefs>(
    "cortex-notif-prefs",
    {
      defaultValue: DEFAULT_NOTIF_PREFS,
    },
  );
  // Merge so blobs stored before `mode` existed fall back to the default.
  const notifPrefs: NotifPrefs = { ...DEFAULT_NOTIF_PREFS, ...rawNotifPrefs };
  const [presence, setPresence] = useState<Record<number, boolean>>({});

  const treeRef = useRef<FileTreeHandle>(null);
  const dialogRef = useRef(null);

  // Refs so the notification effect (which only reacts to `overview`) can read
  // the current org/me/view without re-subscribing on every keystroke.
  const orgRef = useRef<OrgData | null>(null);
  orgRef.current = org;
  const meRef = useRef(me);
  meRef.current = me;
  const sectionRef = useRef(section);
  sectionRef.current = section;
  const settingsRef = useRef(settingsOpen);
  settingsRef.current = settingsOpen;
  const activeKeyRef = useRef<string | null>(null); // assigned during render, below
  const notifiedRef = useRef<Record<string, number>>({}); // thread -> last notified msg id
  const notifySeeded = useRef(false); // skip the backlog present on first load
  const notificationScopeRef = useRef<typeof notificationScope | null>(null);
  const overviewRef = useRef(overview);
  overviewRef.current = overview;
  const notificationToasts = useRef(new Map<ReturnType<typeof toast>, string>());
  const desktopNotifications = useRef(new Map<string, Notification>());
  const desktopAllowed = useRef(false);
  desktopAllowed.current = desktopEnabled && notifPrefs.mode !== "silent";

  useLayoutEffect(() => {
    if (!desktopAllowed.current) {
      desktopNotifications.current.forEach((n) => n.close());
      desktopNotifications.current.clear();
    }
  }, [desktopEnabled, notifPrefs.mode]);

  useLayoutEffect(() => {
    notificationScopeRef.current = notificationScope;
    notifiedRef.current = {};
    notifySeeded.current = false;
    return () => {
      notificationScopeRef.current = null;
      notificationToasts.current.forEach((_, id) => toast.close(id));
      notificationToasts.current.clear();
      desktopNotifications.current.forEach((n) => n.close());
      desktopNotifications.current.clear();
    };
  }, [notificationScope]);

  useLayoutEffect(() => {
    // All preview surfaces share the roster-projected, current overview. Close
    // already displayed previews synchronously on an admitted access loss.
    const available = new Set(overview ? overviewThreads(overview).map(t => t.key) : []);
    notificationToasts.current.forEach((key, id) => {
      if (!available.has(key)) { notificationToasts.current.delete(id); toast.close(id); }
    });
    desktopNotifications.current.forEach((n, key) => {
      if (!available.has(key)) { desktopNotifications.current.delete(key); n.close(); }
    });
    for (const key of Object.keys(notifiedRef.current)) {
      if (!available.has(key)) delete notifiedRef.current[key];
    }
    if (!overview) notifySeeded.current = false;
  }, [overview]);

  function openNotification(target: ChatNotificationTarget) {
    if (notificationScopeRef.current !== notificationScope) return;
    const current = overviewRef.current;
    if (target.kind === "group") {
      if (!orgRef.current?.groups.some(g => g.id === target.groupId)) return;
      if (!current?.gss.some((s) => s.group_id === target.groupId)) return;
      setChatSpace(target.groupId);
      setChatTarget({ kind: "group" });
    } else {
      if (!orgRef.current?.members.some(m => m.id === target.userId)) return;
      if (!current?.dms.some((s) => s.peer_id === target.userId)) return;
      setChatTarget({ kind: "dm", userId: target.userId });
    }
    setSettingsOpen(false);
    if (!compact) setSidebarCollapsed(false);
    setSection("chat");
    showMobileDetail();
  }

  // VS Code-style shortcuts the browser lets us intercept. (Ctrl+T/W/N/Tab are
  // reserved by the browser itself and can't be captured by a web app.)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (e.key === ",") {
        e.preventDefault();
        setSettingsOpen(true);
      } else if (k === "p" && e.shiftKey) {
        e.preventDefault();
        setPalette("commands");
      } else if (k === "p") {
        e.preventDefault();
        setPalette("files");
      } else if (k === "b") {
        e.preventDefault();
        toggleSidebar();
      } else if (k === "k") {
        e.preventDefault();
        setPalette("all");
      } else if (k === "s") {
        // Everything syncs live; swallow the browser's "save page" dialog.
        e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleSidebar]);

  const candidateSpace = chatSpace === undefined ? activeGroupId : chatSpace;
  const chatGroup = org?.groups.find(g => g.id === candidateSpace && g.org_id === overviewOrg);
  const chatGroupId = chatGroup?.id ?? null;
  useLayoutEffect(() => {
    if (chatSpace != null && !chatGroup) setChatSpace(null);
    else if (chatSpace === undefined && section === "chat" && chatTarget.kind === "group" && chatGroup) {
      // Pin even the default room once it is shown. Later file navigation
      // cannot silently retarget that conversation or its unsent draft.
      setChatSpace(chatGroup.id);
    }
  }, [chatGroup, chatSpace, section, chatTarget.kind]);
  const selectedChatKey = resolvedChatTarget(
    overviewOrg, org?.groups ?? [], org?.members ?? [], chatGroupId, chatTarget,
  );
  const alertModeSelection = useRef<{ visit: object | null; key: string | null }>({ visit: null, key: null });
  alertModeSelection.current = { visit: alertModeVisit, key: selectedChatKey };
  function setSelectedAlertMode(mode: ConversationAlertMode) {
    const key = selectedChatKey;
    if (!key || !alertModeVisit || !alertModeAvailable.has(key) ||
        notificationScopeRef.current !== notificationScope ||
        alertModeSelection.current.visit !== alertModeVisit || alertModeSelection.current.key !== key) return;
    const before = alertModes.mode(alertModeVisit, key);
    if (!alertModes.setMode(alertModeVisit, key, mode)) return;
    refreshAlertModes(version => version + 1);
    if (conversationAlertModeTightened(before, mode)) {
      // Close only this thread's existing transient alerts on tightening.
      // The passive inbox, unread summaries and markers are untouched.
      notificationToasts.current.forEach((threadKey, id) => {
        if (threadKey === key) {
          notificationToasts.current.delete(id);
          toast.close(id);
        }
      });
      const desktop = desktopNotifications.current.get(key);
      desktopNotifications.current.delete(key);
      desktop?.close();
    }
  }
  const openChatKey = section === "chat" && !settingsOpen && detailVisible ? selectedChatKey : null;
  const onChatSeen = useCallback((id: number) => {
    if (!openChatKey || notificationScopeRef.current !== notificationScope ||
        document.hidden || !document.hasFocus()) return;
    setRead(prev => advanceVisibleRead(prev, openChatKey, id));
  }, [openChatKey, notificationScope, setRead]);

  // Who's online, for presence dots in the chat sidebar.
  useEffect(() => {
    let stop = false;
    const poll = async () => {
      try {
        const r = await api.getPresence(orgId);
        if (stop) return;
        const next = Object.fromEntries(
          r.presence.map((p) => [p.id, p.online]),
        );
        setPresence((prev) =>
          JSON.stringify(prev) === JSON.stringify(next) ? prev : next,
        );
      } catch {
        /* ignore */
      }
    };
    poll();
    const id = window.setInterval(poll, 20000);
    return () => {
      stop = true;
      window.clearInterval(id);
    };
  }, [orgId]);

  // The file you land on is the file you were looking for: keep a short
  // per-workspace history for the empty state and the dock's Recent list.
  useEffect(() => {
    const g = groups[Math.min(focused, groups.length - 1)];
    const id = g?.activeId;
    if (id == null || activeWsId == null) return;
    setRecents((prev) => {
      const list = prev[activeWsId] ?? [];
      if (list[0] === id) return prev;
      return {
        ...prev,
        [activeWsId]: [id, ...list.filter((x) => x !== id)].slice(0, 12),
      };
    });
  }, [groups, focused, activeWsId, setRecents]);

  // Process authorized overview updates only. Browser permission is never
  // requested here; the explicit Settings control is the sole entry point.
  useEffect(() => {
    if (!overview) return;
    const o = orgRef.current;
    const meNow = meRef.current;
    const meMember = o?.members.find((m) => m.email === meNow.email);
    const myId = meMember?.id;
    const nameOf = (id: number) => {
      const m = o?.members.find((x) => x.id === id);
      return m ? m.name || m.email : "Someone";
    };
    const background = appInBackground(document.hidden, document.hasFocus());
    const notifPrefsRef = notifPrefs;

    const consider = (
      key: string,
      s: api.ThreadSummary | undefined | null,
      isWs: boolean,
      open: () => void,
    ) => {
      if (!s) return;
      // Seed and advance before self / muted / read filters. Switching a
      // preference back on does not replay messages observed while disabled.
      const prevId = notifiedRef.current[key] ?? 0;
      if (!advanceNotificationWatermark(notifiedRef.current, key, s.last_id)) return;
      const mode = effectiveConversationAlertMode(notifPrefsRef.mode, alertModes.mode(alertModeVisit, key));
      if (s.last_sender === myId || mode === "silent") return;
      const mention = notificationMention(s.body, meMember, o?.members ?? [], isWs);
      // The conversation mode restricts all existing transient channels.
      if (mode === "mentions" && !mention) return;
      // Already read — here or on another device (the server's unread count is
      // computed from the read markers this client keeps sending). Mentions
      // always get through so you never miss one.
      if (
        !mention &&
        s.unread === 0 &&
        s.last_id <= Math.max(prevId, readRef.current[key] ?? 0)
      )
        return;
      const viewing =
        !background &&
        sectionRef.current === "chat" &&
        !settingsRef.current &&
        activeKeyRef.current === key &&
        (readRef.current[key] ?? 0) >= s.last_id;
      if (viewing) return; // this message, not merely its thread, was viewed
      const who = isWs
        ? `${nameOf(s.last_sender)} · group`
        : nameOf(s.last_sender);
      const body = s.body?.startsWith("![")
        ? "📷 Photo"
        : s.body || "New message";
      // In-app toast: a clickable popup inside the app for every matching
      // message while it's in the foreground (and even backgrounded ones,
      // since desktop notifications may be blocked by the browser).
      if (notifPrefsRef.inApp) {
        const id = toast({
          position: "bottom-right",
          duration: 5000,
          onCloseComplete: () => notificationToasts.current.delete(id),
          render: ({ onClose }) => (
            <Box
              as="button"
              type="button"
              textAlign="left"
              onClick={() => {
                if (notificationToasts.current.has(id)) open();
                onClose();
              }}
              cursor="pointer"
              bg="surface.raised"
              border="1px solid"
              borderColor={mention ? "brand.500" : "surface.border"}
              boxShadow="pop"
              borderRadius="md"
              px={4}
              py={3}
              minW="280px"
              maxW="360px"
            >
              <Flex align="center" gap={2}>
                {mention && (
                  <Icon
                    as={VscBell}
                    color="brand.400"
                    boxSize={4}
                    flexShrink={0}
                  />
                )}
                <Text fontSize="sm" fontWeight={600} isTruncated flex={1}>
                  {mention ? `${who} mentioned you` : who}
                </Text>
              </Flex>
              <Text fontSize="xs" color="ink.muted" noOfLines={2} mt={1}>
                {body}
              </Text>
            </Box>
          ),
        });
        notificationToasts.current.set(id, key);
      }
      // Sound: play a chime for any matching message when the app is in the foreground.
      if (!background && notifPrefsRef.sound) playNotifSound();
      // System-level alerts contain no private content and require a fresh,
      // unread message, a scoped opt-in and granted browser permission.
      if (!shouldDeliverDesktop({
        enabled: desktopEnabled && notificationScopeRef.current === notificationScope,
        permission: browserNotificationPermission(),
        hidden: document.hidden,
        focused: document.hasFocus(),
        seeded: notifySeeded.current,
        viewerKnown: myId != null,
        mode,
        mention,
        unread: s.unread,
        id: s.last_id,
        readThrough: readRef.current[key] ?? 0,
      })) return;
      const n = showPrivateDesktopAlert();
      if (!n) return;
      desktopNotifications.current.get(key)?.close();
      desktopNotifications.current.set(key, n);
      n.onclose = () => {
        if (desktopNotifications.current.get(key) === n) desktopNotifications.current.delete(key);
      };
      n.onclick = () => {
        if (desktopNotifications.current.get(key) !== n || !desktopAllowed.current || browserNotificationPermission() !== "granted" || notificationScopeRef.current !== notificationScope) {
          n.close();
          return;
        }
        window.focus();
        open();
        n.close();
      };
    };

    const threads = overviewThreads(overview).filter(({ target }) =>
      target.kind === "dm" || o?.groups.some(g => g.id === target.groupId),
    );
    const available = new Set(threads.map(({ key }) => key));
    for (const key of Object.keys(notifiedRef.current)) {
      if (!available.has(key)) delete notifiedRef.current[key];
    }
    desktopNotifications.current.forEach((n, key) => {
      if (!available.has(key)) {
        n.close();
        desktopNotifications.current.delete(key);
      }
    });
    for (const { key, target, summary } of threads) {
      consider(key, summary, target.kind === "group", () =>
        openNotification(target),
      );
    }
    notifySeeded.current = true;
  }, [overview, notificationScope]);

  const uploadDenials = useRef(new Map<number, { denied: boolean }>());
  const activeUploadAdmission = activeWsId === null ? undefined : uploadDenials.current.get(activeWsId);
  const uploadPicker = useRef<{ targetId: number; dismiss: () => void } | null>(null);
  useLayoutEffect(() => () => { uploadPicker.current?.dismiss(); }, [workspaceVisit]);
  const editorLike = section === "explorer";

  // Drag the sidebar's right edge to resize it (persisted).
  function startSidebarDrag(e: ReactMouseEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarW;
    const move = (ev: MouseEvent) =>
      setSidebarW(Math.min(520, Math.max(180, startW + ev.clientX - startX)));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }

  const fail = (e: unknown) =>
    toast({
      title: e instanceof Error ? e.message : "Something went wrong",
      status: "error",
      duration: 3500,
    });

  const wsRef = useRef<Workspace[]>([]);

  const loadOrg = useCallback(async () => {
    const epoch = ++orgReadEpoch.current;
    let data: api.OrgData;
    try {
      data = await api.getOrg(orgId);
      if (!data || (data.org !== null && !Number.isSafeInteger(data.org?.id)) ||
          !Array.isArray(data.groups) || !Array.isArray(data.workspaces) || !Array.isArray(data.members)) {
        throw new Error("The workspace response was incomplete.");
      }
    } catch (error) {
      if (epoch !== orgReadEpoch.current || !visitMounted.current) return null;
      if (chatAccessLost(error)) {
        chatDrafts.purge();
        onOrgReadProblem("denied");
      } else if (!orgRef.current?.org) {
        onOrgReadProblem("unavailable");
      }
      // A transient refresh failure may retain only this visit's successful
      // workspace. Never turn a failed read into a successful empty roster.
      throw error;
    }
    if (epoch !== orgReadEpoch.current || !visitMounted.current) return null;
    setOrg(data);
    wsRef.current = data.workspaces;
    setActiveWsId((cur) => {
      if (cur && data.workspaces.some((w) => w.id === cur)) return cur;
      if (initialWorkspaceId && data.workspaces.some((w) => w.id === initialWorkspaceId)) return initialWorkspaceId;
      if (orgId == null) {
        const slug = window.location.pathname.replace(/^\/+/, "").split("/")[0];
        const bySlug = data.workspaces.find((w) => w.slug === slug);
        if (bySlug) return bySlug.id;
      }
      return data.workspaces[0]?.id ?? null;
    });
    return data;
  }, [orgId, initialWorkspaceId, chatDrafts, onOrgReadProblem]);

  // The active group follows the active workspace (a workspace lives inside
  // one group), unless the user explicitly picked an empty group.
  const activeGroup = org?.groups.find((g) => g.id === activeGroupId);

  useEffect(() => {
    if (activeWsId == null) return;
    const w = org?.workspaces.find((x) => x.id === activeWsId);
    if (w) setActiveGroupId(w.group_id);
  }, [activeWsId, org]);

  useEffect(() => {
    // loadOrg has already surfaced initial failure/denial; consume only the
    // rejected promise here. Mutation callers still receive refresh failures.
    void loadOrg().catch(() => {});
  }, [loadOrg]);

  // Keep the URL (/slug) in sync with the active workspace (member view only).
  useEffect(() => {
    if (orgId != null || activeWsId == null) return;
    const w = wsRef.current.find((x) => x.id === activeWsId);
    const cur = window.location.pathname.replace(/^\/+/, "").split("/")[0];
    if (w && cur !== w.slug) window.history.replaceState({}, "", "/" + w.slug);
  }, [activeWsId, orgId]);

  useEffect(() => {
    if (orgId != null) return;
    const onPop = () => {
      const slug = window.location.pathname.replace(/^\/+/, "").split("/")[0];
      const m = wsRef.current.find((w) => w.slug === slug);
      if (m) {
        setActiveWsId(m.id);
        setGroups(EMPTY_GROUPS);
        setFocused(0);
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [orgId]);

  // Files are stable identity-wise (id, path, doc, kind, mime); comparing the
  // fetched list against the current one keeps the 5s Explorer poll from
  // re-rendering the whole (potentially huge) file tree on idle.
  const sameFiles = (a: FileRow[], b: FileRow[]) => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const x = a[i];
      const y = b[i];
      if (
        x.id !== y.id ||
        x.path !== y.path ||
        x.doc_id !== y.doc_id ||
        x.kind !== y.kind ||
        (x.mime ?? "") !== (y.mime ?? "")
      )
        return false;
    }
    return true;
  };

  const loadWs = useCallback(() => {
    void workspaceVisit.read(
      () => (visitMounted.current ? latestVisit.current : null),
      api.getWorkspace,
      (d, stillCurrent) => {
        // This accepted current read can admit new upload intentions, but
        // create a different token so the old ones never resume after denial.
        if (stillCurrent() && uploadDenials.current.get(d.workspace.id)?.denied) {
          uploadDenials.current.set(d.workspace.id, { denied: false });
        }
        setFileReadProblem(prev => stillCurrent() ? null : prev);
        // Drop tabs for deleted files only inside the visit that requested
        // this list. An earlier read may resolve while the user is elsewhere.
        const exist = new Set(d.files.map((f) => f.id));
        setSnapshot((prev) => {
          if (!stillCurrent()) return prev;
          if (
            prev?.visit === workspaceVisit &&
            sameFiles(prev.detail.files, d.files)
          )
            return prev;
          return { visit: workspaceVisit, detail: d };
        });
        setGroups((gs) => {
          if (!stillCurrent()) return gs;
          const next = pruneGroups(gs, exist);
          return JSON.stringify(next) === JSON.stringify(gs) ? gs : next;
        });
      },
      (stillCurrent, kind, stillVisit) => {
        if (kind === "denied" && stillVisit() && workspaceVisit.workspaceId !== null) {
          const id = workspaceVisit.workspaceId;
          // Invalidate immediately, before deferred React updates. No old
          // chooser or remaining queued upload may survive explicit denial.
          uploadDenials.current.set(id, { denied: true });
          if (uploadPicker.current?.targetId === id) uploadPicker.current.dismiss();
        }
        setFileReadProblem(prev => !stillCurrent() ||
          (prev?.visit === workspaceVisit && prev.kind === kind) ? prev : { visit: workspaceVisit, kind });
        if (kind !== "retryable") {
          // Clear an admitted list and its tabs even if another retry settles
          // before React processes the denial. Never clear a different visit.
          setSnapshot(prev => stillVisit() ? null : prev);
          setGroups(prev => stillVisit() ? EMPTY_GROUPS : prev);
        }
      },
    );
  }, [workspaceVisit]);

  useEffect(loadWs, [loadWs]);

  // Live Explorer: poll the file list while the Explorer is visible so files
  // uploaded/deleted by teammates appear (and disappear) without a manual
  // refresh. loadWs also prunes tabs for deleted files.
  useEffect(() => {
    if (section !== "explorer" || settingsOpen) return;
    const id = window.setInterval(loadWs, 5000);
    return () => window.clearInterval(id);
  }, [section, settingsOpen, loadWs]);

  // Pick a group from the chat list: switch the conversation and STAY in chat
  // (the messenger flow), unlike the Explorer switcher which jumps to Explorer.
  function selectGroupChat(id: number, fresh = orgRef.current) {
    if (!fresh?.groups.some(g => g.id === id && g.org_id === overviewOrg)) return;
    setChatSpace(id);
    setChatTarget({ kind: "group" });
    setSettingsOpen(false);
    showMobileDetail();
  }

  function selectWorkspace(id: number) {
    setActiveWsId(id);
    setGroups(EMPTY_GROUPS);
    setFocused(0);
    setSection("explorer");
    if (orgId == null) {
      const w = wsRef.current.find((x) => x.id === id);
      if (w) window.history.pushState({}, "", "/" + w.slug);
    }
  }

  // Pick a group from the sidebar (Groups panel): make it the active group and
  // open its home workspace (the one named like the group, else the first) —
  // groups hold the workspaces.
  function selectGroup(id: number, fresh = org) {
    const g = fresh?.groups.find((x) => x.id === id);
    setActiveGroupId(id);
    if (!compact) setSidebarCollapsed(false);
    if (g) {
      const wss = (fresh?.workspaces ?? []).filter((w) => w.group_id === g.id);
      const home = wss.find((w) => w.name === g.name) ?? wss[0];
      if (home) selectWorkspace(home.id);
      else {
        setActiveWsId(null);
        setGroups(EMPTY_GROUPS);
        setFocused(0);
      }
    }
  }

  function openFile(file: FileRow) {
    const stillCurrent = () =>
      visitMounted.current && latestVisit.current === workspaceVisit;
    if (!stillCurrent() || file.workspace_id !== activeWsId) return;
    setSettingsOpen(false); // opening a file leaves the Settings view
    showMobileDetail();
    setGroups((gs) => {
      if (!stillCurrent()) return gs;
      const g = gs.map((x) => ({ ...x }));
      const cur = g[focused] ?? g[0];
      if (!cur.fileIds.includes(file.id))
        cur.fileIds = [...cur.fileIds, file.id];
      cur.activeId = file.id;
      return g;
    });
    setSection("explorer");
  }

  function navigateLinkedFile(location: FileLocation, verified: LocatedWorkspace, current: () => boolean) {
    if (!current() || !linkScopeCurrent()) return false;
    if (location.org_id !== overviewOrg) {
      // A root explicitly selected Switch organization. Handoff only the
      // canonical locator; the destination will require a fresh resolution
      // and explicit Open, rather than auto-opening a row in another tenant.
      if (me.role !== "root" || !onNavigateOrg) return false;
      links.close();
      onNavigateOrg(location.org_id, location.workspace_id, "#cortex-file=" + location.doc_id);
      return true;
    }

    // The explicit action already completed a fresh authorized org/workspace
    // read and exact stable-ID match. Commit that exact snapshot to a NEW
    // workspace visit, even for the same workspace, fencing previous reads.
    const previousWorkspace = latestVisit.current.workspaceId;
    const destination = new WorkspaceReads(location.workspace_id);
    latestVisit.current = destination;
    setWorkspaceVisit(destination);
    // A previous org request must not reinstall an older roster/workspace
    // list after this freshly authorized navigation. Invalidate it now.
    orgReadEpoch.current++;
    orgRef.current = verified.org;
    setOrg(verified.org);
    wsRef.current = verified.org.workspaces;
    setActiveGroupId(location.group_id);
    const stillDestination = () => visitMounted.current && latestVisit.current === destination;
    setSnapshot(prev => stillDestination() ? { visit: destination, detail: verified.detail } : prev);
    const exist = new Set(verified.detail.files.map(f => f.id));
    setGroups(prev => {
      if (!stillDestination()) return prev;
      const next = previousWorkspace === location.workspace_id
        ? pruneGroups(prev, exist).map(g => ({ ...g, fileIds: [...g.fileIds] }))
        : [{ fileIds: [] as number[], activeId: null }];
      const first = next[0];
      if (!first.fileIds.includes(verified.file.id)) first.fileIds.push(verified.file.id);
      first.activeId = verified.file.id;
      return next;
    });
    setFocused(0);
    setSettingsOpen(false);
    setSection("explorer");
    showMobileDetail();
    if (orgId == null) {
      try { window.history.pushState({}, "", "/" + verified.detail.workspace.slug); } catch { /* view is already selected */ }
    }
    links.close();
    return true;
  }

  function selectTab(gi: number, id: number) {
    setSettingsOpen(false); // selecting a file tab leaves Settings
    setGroups((gs) =>
      gs.map((g, i) => (i === gi ? { ...g, activeId: id } : g)),
    );
    setFocused(gi);
  }

  function focusGroup(gi: number) {
    setFocused(gi);
  }

  function closeTab(gi: number, id: number) {
    setGroups((gs) => {
      const mapped = gs.map((g, i) => {
        if (i !== gi) return g;
        const ids = g.fileIds.filter((x) => x !== id);
        return {
          fileIds: ids,
          activeId:
            g.activeId === id ? (ids[ids.length - 1] ?? null) : g.activeId,
        };
      });
      const pruned = mapped.filter((g) => g.fileIds.length > 0);
      return pruned.length ? pruned : EMPTY_GROUPS;
    });
    setFocused(0);
  }

  function splitGroup(gi: number) {
    setGroups((gs) => {
      if (gs.length >= 2) return gs;
      const active = gs[gi]?.activeId;
      if (active == null) return gs;
      return [...gs, { fileIds: [active], activeId: active }];
    });
    setFocused(1);
  }

  function reorderTab(gi: number, id: number, toIndex: number) {
    setGroups((gs) =>
      gs.map((g, i) => {
        if (i !== gi) return g;
        const arr = g.fileIds.filter((x) => x !== id);
        arr.splice(Math.max(0, Math.min(toIndex, arr.length)), 0, id);
        return { fileIds: arr, activeId: g.activeId };
      }),
    );
  }

  function moveTab(fromG: number, id: number, toG: number) {
    if (fromG === toG) return;
    setGroups((gs) => {
      const g = gs.map((x) => ({
        fileIds: [...x.fileIds],
        activeId: x.activeId,
      }));
      if (!g[fromG] || !g[toG]) return gs;
      g[fromG].fileIds = g[fromG].fileIds.filter((x) => x !== id);
      if (g[fromG].activeId === id)
        g[fromG].activeId =
          g[fromG].fileIds[g[fromG].fileIds.length - 1] ?? null;
      if (!g[toG].fileIds.includes(id))
        g[toG].fileIds = [...g[toG].fileIds, id];
      g[toG].activeId = id;
      const pruned = g.filter((x) => x.fileIds.length > 0);
      return pruned.length ? pruned : EMPTY_GROUPS;
    });
    setFocused(0);
  }

  // Open a file (dragged from the Explorer) into a specific group.
  function openInGroup(gi: number, fileId: number) {
    const stillCurrent = () =>
      visitMounted.current && latestVisit.current === workspaceVisit;
    if (!stillCurrent()) return;
    setGroups((gs) => {
      if (!stillCurrent()) return gs;
      return gs.map((g, i) =>
        i === gi
          ? {
              fileIds: g.fileIds.includes(fileId)
                ? g.fileIds
                : [...g.fileIds, fileId],
              activeId: fileId,
            }
          : g,
      );
    });
    setFocused(gi);
    setSection("explorer");
  }

  // Split into a second group holding the given file (drag to the right edge).
  function splitFile(fileId: number) {
    setGroups((gs) => {
      if (gs.length >= 2) {
        return gs.map((g, i) =>
          i === 1
            ? {
                fileIds: g.fileIds.includes(fileId)
                  ? g.fileIds
                  : [...g.fileIds, fileId],
                activeId: fileId,
              }
            : g,
        );
      }
      return [...gs, { fileIds: [fileId], activeId: fileId }];
    });
    setFocused(1);
  }

  async function run(
    fn: () => Promise<unknown>,
    then?: () => void,
    ok?: string,
  ) {
    try {
      await fn();
      then?.();
      if (ok) toast({ title: ok, status: "success", duration: 2000 });
    } catch (e) {
      fail(e);
    }
  }

  function newGroup() {
    if (overviewOrg == null) {
      toast({ title: "Group creation is unavailable until your organization membership is loaded.", status: "info", duration: 3500 });
      return;
    }
    setGroupDraft({ orgId: overviewOrg, actorId: overviewMember?.id ?? null, email: me.email, role: me.role });
  }

  // Create a workspace (file project) inside the given group (or the active
  // one when called from the Explorer switcher without a group id).
  function newWorkspaceInGroup(groupId?: number) {
    const gid = groupId ?? activeGroupId;
    if (gid == null) return;
    const data = orgRef.current;
    const group = data?.groups.find(g => g.id === gid && g.org_id === overviewOrg);
    if (!group || overviewOrg == null) return;
    const scope = { orgId: overviewOrg, actorId: me.role === "root" ? null : overviewMember?.id ?? null,
      email: me.email, role: me.role, group: { ...group } };
    if (!sameProjectScope(scope, data)) return;
    setProjectDraft(scope);
  }

  // The selected membership dialog is not the active conversation. Bind it
  // to the exact current actor, organization and clicked group.
  function openMembers(g: Group) {
    const selected = orgRef.current?.groups.find(x => x.id === g.id && x.org_id === g.org_id);
    if (!selected || overviewOrg !== selected.org_id) return;
    setMembershipVisit({ group: selected, scope: {
      groupId: selected.id, orgId: selected.org_id,
      actorEmail: me.email, actorRole: me.role,
    } });
  }

  function openInvitationInbox() {
    const scope = resolvedInvitationInbox(meRef.current, orgRef.current, orgId);
    if (scope) setInvitationInbox({ scope, incarnation: invitationIncarnation.current });
  }

  // A confirmed acceptance reloads current membership only; the opaque offer
  // never supplies a navigation target. Preserve the current editor/chat if
  // still accessible, or clear departed resources when the fresh scope says
  // they are no longer available. Never pick the newly joined group for them.
  async function refreshAcceptedInvitation(visit: { scope: GroupInvitationInboxScope; incarnation: number }) {
    const current = () => visitMounted.current && visit.incarnation === invitationIncarnation.current &&
      sameInvitationInbox(visit.scope, resolvedInvitationInbox(meRef.current, orgRef.current, orgId));
    if (!current()) return;
    const epoch = ++orgReadEpoch.current;
    try {
      const data = await api.getOrg(orgId);
      if (!current() || epoch !== orgReadEpoch.current) return;
      if (!sameInvitationInbox(visit.scope, resolvedInvitationInbox(meRef.current, data, orgId))) {
        setInvitationInbox(null);
        return;
      }
      const available = new Set(data.workspaces.map(w => w.id));
      const previous = orgRef.current;
      const departed = previous?.groups.filter(g => !data.groups.some(next => next.id === g.id)).map(g => g.id) ?? [];
      orgRef.current = data;
      wsRef.current = data.workspaces;
      setOrg(data);
      const selected = latestVisit.current.workspaceId;
      if (selected != null && !available.has(selected)) {
        setActiveWsId(null); setSnapshot(null); setGroups(EMPTY_GROUPS);
        setFocused(0); setCollapsed(new Set());
        if (orgId == null) window.history.replaceState({}, "", "/");
      }
      setActiveGroupId(id => id != null && !data.groups.some(g => g.id === id) ? null : id);
      if (departed.length) {
        setRecents(old => Object.fromEntries(Object.entries(old).filter(([id]) => available.has(Number(id)))));
        const clipboard = membershipClipboard.current;
        if (clipboard?.items.some(item => !available.has(item.file.workspace_id))) {
          const items = clipboard.items.filter(item => available.has(item.file.workspace_id));
          setFileClipboard(items.length ? { ...clipboard, items } : null);
        }
        departed.forEach(id => {
          delete notifiedRef.current[`g:${id}`];
          desktopNotifications.current.get(`g:${id}`)?.close();
          desktopNotifications.current.delete(`g:${id}`);
        });
        const removedKeys = new Set(departed.map(id => `g:${id}`));
        notificationToasts.current.forEach((key, id) => {
          if (removedKeys.has(key)) { notificationToasts.current.delete(id); toast.close(id); }
        });
      }
    } catch {
      if (current() && epoch === orgReadEpoch.current) {
        toast({ title: "Invitation accepted, but groups could not be refreshed. Reopen your workspace when the server responds.", status: "warning" });
      }
    }
  }

  function membershipScopeCurrent(scope: MembershipScope) {
    return visitMounted.current &&
      meRef.current.email === scope.actorEmail && meRef.current.role === scope.actorRole &&
      orgRef.current?.org?.id === scope.orgId;
  }

  function membershipChanged(scope: MembershipScope, detail: api.GroupDetail) {
    if (!membershipScopeCurrent(scope) ||
        detail.group.id !== scope.groupId || detail.group.org_id !== scope.orgId) return;
    // A pending org request started before the ownership change must not
    // reinstate the old owner's controls.
    orgReadEpoch.current++;
    setOrg(prev => prev?.org?.id === scope.orgId
      ? { ...prev, groups: prev.groups.map(g => updateMembershipGroup(g, detail)) }
      : prev);
  }

  function membershipAccessRemoved(scope: MembershipScope) {
    if (!membershipScopeCurrent(scope)) return;
    const current = orgRef.current;
    if (!current) return;
    orgReadEpoch.current++;
    const { remaining, inaccessible } = removeMembershipGroup(current, scope.groupId);
    chatDrafts.revoke({ kind: "group", id: scope.groupId });
    // Invalidate navigation and callback refs immediately, before the next
    // React commit and before any outstanding workspace read can complete.
    orgRef.current = remaining;
    wsRef.current = remaining.workspaces;
    setOrg(remaining);
    setMembershipVisit(null);
    const currentWs = latestVisit.current.workspaceId;
    const departedWorkspace = currentWs != null && inaccessible.has(currentWs);
    if (departedWorkspace) {
      setActiveWsId(null);
      setSnapshot(null);
      setGroups(EMPTY_GROUPS);
      setFocused(0);
      setCollapsed(new Set());
      if (orgId == null) window.history.replaceState({}, "", "/");
    }
    setActiveGroupId(id => id !== scope.groupId ? id
      : remaining.workspaces.find(w => w.id === currentWs)?.group_id ?? null);
    setRecents(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => !inaccessible.has(Number(id)))));
    const clipboard = membershipClipboard.current;
    if (clipboard?.items.some(item => inaccessible.has(item.file.workspace_id))) {
      const items = clipboard.items.filter(item => !inaccessible.has(item.file.workspace_id));
      setFileClipboard(items.length ? { ...clipboard, items } : null);
    }
    // A departed room may still be present in a late overview response.
    // Only currently listed groups may generate/render notifications.
    delete notifiedRef.current[`g:${scope.groupId}`];
    desktopNotifications.current.get(`g:${scope.groupId}`)?.close();
    desktopNotifications.current.delete(`g:${scope.groupId}`);
    notificationToasts.current.forEach((key, id) => {
      if (key === `g:${scope.groupId}`) { notificationToasts.current.delete(id); toast.close(id); }
    });
  }

  function renameGroup(g: Group) {
    setPrompt({
      title: "Rename group",
      label: "Name",
      initial: g.name,
      cta: "Rename",
      onSubmit: (name) => run(() => api.renameGroup(g.id, name), loadOrg),
    });
  }

  function deleteGroup(g: Group) {
    setConfirm({
      title: "Delete group",
      body: `Delete "${groupLabel(g)}" and everything in it (workspaces, files, chat)? This can't be undone.`,
      onConfirm: () =>
        run(
          () => api.deleteGroup(g.id),
          () => {
            setActiveGroupId(null);
            setActiveWsId(null);
            loadOrg();
          },
        ),
    });
  }

  function openWorkspaceOwner(w: Workspace) {
    const data = orgRef.current;
    const selected = data?.workspaces.find(item => item.id === w.id && item.group_id === w.group_id);
    const group = data?.groups.find(item => item.id === selected?.group_id);
    const actor = data?.members.find(m => m.email === me.email);
    if (!selected || !group || group.org_id !== overviewOrg || group.scope === "personal" ||
        (me.role !== "root" && (!actor || actor.role !== me.role))) return;
    setOwnerVisit({ orgId: group.org_id, groupId: group.id, workspaceId: selected.id,
      actorEmail: me.email, actorRole: me.role, actorId: me.role === "root" ? null : actor!.id });
  }

  function renameWorkspace(w: Workspace) {
    setPrompt({
      title: "Rename workspace",
      label: "Name",
      initial: w.name,
      cta: "Rename",
      onSubmit: (name) => run(() => api.renameWorkspace(w.id, name), loadOrg),
    });
  }

  function deleteWorkspace(w: Workspace) {
    setConfirm({
      title: "Delete workspace",
      body: `Delete "${w.name}" and everything in it? This can't be undone.`,
      onConfirm: () =>
        run(
          () => api.deleteWorkspace(w.id),
          () => {
            setActiveWsId(null);
            loadOrg();
          },
        ),
    });
  }

  async function chooseWorkspaceAction(kind: "merge" | "group", source: Workspace) {
    if (!org) return;
    const currentOrgId = org.org?.id ?? orgId;
    if (currentOrgId == null) return;
    try {
      // The owner can select a group/workspace in any org. Org admins can only
      // select targets in their own org (enforced again by the API).
      const all: { name: string; id: number; data: OrgData }[] = me.role === "root"
        ? await Promise.all((await api.adminListOrgs()).orgs.map(async (entry) => ({
            name: entry.name,
            id: entry.id,
            data: await api.getOrg(entry.id),
          })))
        : [{ name: org.org?.name ?? "Org", id: currentOrgId, data: org }];
      const options = all.flatMap(({ name, id, data }) =>
        kind === "merge"
          ? data.workspaces.filter((w) => w.id !== source.id).map((w) => ({
              id: w.id,
              orgId: id,
              groupId: w.group_id,
              label: `${name} / ${data.groups.find((g) => g.id === w.group_id)?.name ?? "Group"} / ${w.name}`,
            }))
          : data.groups.filter((g) => g.id !== source.group_id).map((g) => ({
              id: g.id,
              orgId: id,
              groupId: g.id,
              label: `${name} / ${g.name}`,
            })),
      );
      if (!options.length) {
        toast({ title: "Create another workspace or group first", status: "info" });
        return;
      }
      setWorkspaceAction({ kind, source, targetId: options[0].id, options });
    } catch (e) {
      fail(e);
    }
  }

  function confirmWorkspaceAction() {
    if (!workspaceAction) return;
    const { kind, source, targetId, options } = workspaceAction;
    const target = options.find((o) => o.id === targetId);
    if (!target) return;
    setWorkspaceAction(null);
    // Switching orgs remounts the explorer, so clipboard state lives in the
    // owner console. Same-org operations just refresh the current explorer.
    const after = () => {
      if (target.orgId !== org?.org?.id && onNavigateOrg) {
        onNavigateOrg(target.orgId, kind === "merge" ? targetId : source.id);
      } else {
        setActiveGroupId(target.groupId);
        if (kind === "merge" || source.id === activeWsId) {
          setActiveWsId(kind === "merge" ? targetId : source.id);
        }
        loadOrg();
      }
    };
    if (kind === "merge") {
      setConfirm({
        title: "Merge workspaces",
        body: `Move every file from "${source.name}" into "${target.label}", numbering conflicts, then permanently remove "${source.name}"? Open editors will reconnect. This cannot be undone.`,
        cta: "Merge",
        onConfirm: () => run(
          () => api.mergeWorkspaces(source.id, targetId),
          after,
          "Workspaces merged",
        ),
      });
    } else {
      setConfirm({
        title: "Move workspace",
        body: `Move "${source.name}" to "${target.label}"? Its members may gain or lose access; open editors will reconnect.`,
        cta: "Move",
        onConfirm: () => run(
          () => api.moveWorkspaceToGroup(source.id, targetId),
          after,
          "Workspace moved",
        ),
      });
    }
  }

  // ----- file operations (from the tree; inline create/rename, themed confirm) -----
  function createPath(path: string) {
    if (activeWsId == null) return;
    run(async () => {
      let file: api.FileRow;
      if (/\.board$/i.test(path)) {
        // Whiteboards are binary-kind files seeded with an empty Excalidraw
        // scene (createFile would make an OT text doc the blob route rejects).
        const scene = new File([api.emptyBoardScene()], path, {
          type: "application/octet-stream",
        });
        ({ file } = await api.uploadFile(activeWsId, scene, path));
      } else {
        ({ file } = await api.createFile(activeWsId, path));
      }
      loadWs();
      if (!path.endsWith("/.keep")) openFile(file);
    });
  }

  function movePath(id: number, newPath: string) {
    run(() => api.moveFile(id, newPath), loadWs);
  }

  // A native chooser may outlive its originating screen. Bind each opening to
  // its own input and callback; never rebind a late selection to a new target.
  function captureUploadTarget(id: number, admission: { denied: boolean } | undefined) {
    return () => !admission?.denied && uploadDenials.current.get(id) === admission &&
      visitMounted.current && latestVisit.current === workspaceVisit &&
      wsRef.current.some(w => w.id === id);
  }

  function pickUpload(
    workspaceId: number,
    kind: "files" | "folder" | "zip",
    picked: (files: File[], stillCurrent: () => boolean) => void,
  ) {
    // The active explorer callbacks may have originated before a denial.
    const stillCurrent = captureUploadTarget(workspaceId, workspaceId === activeWsId
      ? activeUploadAdmission : uploadDenials.current.get(workspaceId));
    if (!stillCurrent()) return;
    uploadPicker.current?.dismiss();
    const input = document.createElement("input");
    input.type = "file";
    input.hidden = true;
    if (kind === "zip") input.accept = ".zip,application/zip";
    else input.multiple = true;
    if (kind === "folder") input.setAttribute("webkitdirectory", "");
    const dismiss = () => {
      input.onchange = null;
      input.oncancel = null;
      input.remove();
      if (uploadPicker.current?.dismiss === dismiss) uploadPicker.current = null;
    };
    uploadPicker.current = { targetId: workspaceId, dismiss };
    input.oncancel = dismiss;
    input.onchange = () => {
      const files = Array.from(input.files ?? []);
      dismiss();
      if (files.length && stillCurrent()) picked(files, stillCurrent);
    };
    document.body.appendChild(input);
    try { input.click(); } catch (e) { dismiss(); fail(e); }
  }

  function requestUpload(dir: string, kind: "files" | "folder" = "files") {
    if (activeWsId === null) return;
    pickUpload(activeWsId, kind, files => {
      void uploadFiles(dir, files.map(file => ({
        file, path: kind === "folder" ? file.webkitRelativePath || file.name : file.name,
      })));
    });
  }

  function requestUploadFolder(dir: string) {
    requestUpload(dir, "folder");
  }

  function requestImportZip(workspaceId: number) {
    // The sidebar can explicitly import into a workspace other than the open one.
    pickUpload(workspaceId, "zip", async ([file], stillCurrent) => {
      try {
        const result = await api.importWorkspaceZip(workspaceId, file);
        if (!stillCurrent()) return;
        if (activeWsId === workspaceId) loadWs();
        toast({ title: `Imported ${result.files.length} files`, status: "success" });
      } catch (e) {
        if (stillCurrent()) fail(e);
      }
    });
  }

  // Upload a batch concurrently (bounded), storing each item at its folder-
  // relative path in one request. Name collisions get a " (n)" suffix instead
  // of failing, so re-dropping a folder works like a real file manager.
  async function uploadFiles(dir: string, list: api.UploadItem[] | null) {
    if (!list || activeWsId == null) return;
    const stillCurrent = captureUploadTarget(activeWsId, activeUploadAdmission);
    if (!stillCurrent()) return;
    const queue = Array.from(list).filter((it) => it.path.trim());
    if (queue.length === 0) return;
    const existing = new Set(ws?.files?.map((f) => f.path) ?? []);
    const ok: string[] = [];
    const failed: string[] = [];
    const workers = Array.from(
      { length: Math.min(4, queue.length) },
      async () => {
        while (queue.length && stillCurrent()) {
          const { file, path } = queue.shift()!;
          const rel = path.replace(/\\/g, "/").replace(/^\/+/, "");
          if (!rel) continue;
          const finalPath = dir ? `${dir}/${rel}` : rel;
          const free = freePath(existing, finalPath);
          existing.add(free); // reserve before the next worker chooses a name
          try {
            await api.uploadFile(activeWsId, file, free);
            ok.push(free);
          } catch (e) {
            existing.delete(free);
            failed.push(
              `${free}: ${e instanceof Error ? e.message : "upload failed"}`,
            );
          }
        }
      },
    );
    await Promise.all(workers);
    if (!stillCurrent()) return;
    loadWs();
    if (failed.length === 0) {
      toast({
        title: ok.length === 1 ? "Uploaded" : `Uploaded ${ok.length} files`,
        status: "success",
        duration: 2000,
      });
    } else {
      toast({
        title: `${ok.length} uploaded, ${failed.length} failed`,
        description: failed.slice(0, 3).join("\n"),
        status: "warning",
        duration: 6000,
      });
    }
  }

  // Server-side atomic copy/move: binary bytes never round-trip through the
  // browser, and a folder succeeds or fails as a whole. The returned paths
  // include any numbered names assigned to avoid conflicts.
  async function transferInto(
    targetWsId: number,
    mode: "copy" | "move",
    items: api.TransferItem[],
    conflict: "error" | "rename" = "error",
  ): Promise<void> {
    try {
      const { files } = await api.transferFiles(targetWsId, items, mode, conflict);
      loadWs();
      toast({
        title: `${mode === "copy" ? "Copied" : "Moved"} ${files.length} ${files.length === 1 ? "file" : "files"}`,
        status: "success",
        duration: 2500,
      });
    } catch (e) {
      fail(e);
      throw e; // a Cut remains in the clipboard when a transfer failed
    }
  }

  async function pasteIntoWorkspace(wsId: number) {
    if (!fileClipboard) return;
    const { mode, items } = fileClipboard;
    if (mode === "cut" && items.every((it) => it.file.workspace_id === wsId && it.file.path === it.rel)) {
      setFileClipboard(null); // cutting and pasting in place is a no-op
      return;
    }
    await transferInto(
      wsId,
      mode === "cut" ? "move" : "copy",
      items.map((it) => ({ id: it.file.id, path: it.rel })),
      "rename",
    );
    if (mode === "cut") setFileClipboard(null);
  }

  function deleteFiles(targets: FileRow[], label: string) {
    if (targets.length === 0) return;
    setConfirm({
      title: "Delete",
      body:
        targets.length === 1
          ? `Delete ${label}?`
          : `Delete ${label} and its ${targets.length} files? This can't be undone.`,
      onConfirm: () =>
        run(
          async () => {
            await api.deleteFiles(targets.map((f) => f.id));
          },
          () => {
            loadWs(); // prunes the deleted files out of any open editor groups
          },
        ),
    });
  }

  function toggleFolder(path: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  // Hooks MUST all run before the early returns below (org may still be null
  // on the first render — skipping hooks here would change the hook count
  // between renders and crash with React error #310).
  const focusedIdx = Math.min(focused, groups.length - 1);

  if (!org) return <Box role="status" aria-label="Loading workspace"><Loader /></Box>;

  if (!org.org) {
    return (
      <Flex direction="column" h="100vh" bg="surface.bg" color="ink.base">
        <TopStrip
          onLogout={logoutWithDraftPurge}
          onExit={onExit}
          colorMode={colorMode}
          toggleColorMode={toggleColorMode}
        />
        <Center
          flex={1}
          flexDirection="column"
          gap={3}
          px={6}
          textAlign="center"
        >
          <Icon as={VscOrganization} fontSize="3xl" color="ink.subtle" />
          <Text fontSize="lg" fontWeight="semibold">
            You're not in an org yet
          </Text>
          <Text fontSize="sm" color="ink.muted" maxW="sm">
            The owner needs to assign your account to an org. Once they do, your
            team's workspaces and chat show up here.
          </Text>
        </Center>
      </Flex>
    );
  }

  const canManage = true;
  const activeWs = org.workspaces.find((w) => w.id === activeWsId);

  // Per-thread unread counts + last-message previews for the sidebar. The server
  // already computed counts from our read markers. Opening a thread alone
  // is not evidence that its newest messages have actually been displayed.
  const myId = org.members.find((m) => m.email === me.email)?.id;
  const memberName = (id: number) => {
    const m = org.members.find((x) => x.id === id);
    return m ? m.name || m.email : "";
  };
  // Owners/admins and a group's creator may manage its membership.
  const canManageGroup = (g?: Group) =>
    !!g &&
    g.scope === "group" &&
    (me.role === "root" || me.role === "admin" || g.created_by === myId);
  const canManageWorkspace = (w: Workspace) =>
    me.role === "root" ||
    me.role === "admin" ||
    w.created_by === myId ||
    org.groups.find((g) => g.id === w.group_id)?.created_by === myId;
  activeKeyRef.current = openChatKey;
  const summaryPreview = (s: api.ThreadSummary, isGroup: boolean) => {
    // Empty threads show a quiet placeholder; nothing to preview.
    if (!s.body && !s.last_id) return isGroup ? "No messages yet" : "";
    // Plain-text preview: images become a photo marker, links keep their
    // label, inline formatting is stripped — no raw markdown in the sidebar.
    const body = (s.body || "")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "📷 Photo")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[`*_~>#|]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    const fromMe = s.last_sender === myId;
    const prefix = fromMe
      ? "You: "
      : isGroup
        ? `${memberName(s.last_sender)}: `
        : "";
    return prefix + (body || "New message");
  };

  // Per-group summaries for the messenger-style sidebar: every accessible
  // personal / group / org chat with its own preview, time and unread count.
  const groupThreads: Record<number, api.GroupThreadSummary> = {};
  overview?.gss.forEach((s) => {
    if (!org.groups.some(g => g.id === s.group_id)) return;
    groupThreads[s.group_id] = {
      ...s,
      body: summaryPreview(s, true),
      unread: s.unread,
    };
  });
  const dmUnread: Record<number, number> = {};
  const dmPreview: Record<number, string> = {};
  overview?.dms.forEach((d) => {
    dmUnread[d.peer_id] = d.unread;
    dmPreview[d.peer_id] = summaryPreview(d, false);
  });
  const chatUnreadCount =
    Object.values(groupThreads).reduce((a, s) => a + s.unread, 0) +
    Object.values(dmUnread).reduce((a, b) => a + b, 0);

  const allFiles = ws?.files ?? [];
  const filesById = new Map(allFiles.map((f) => [f.id, f]));
  const resolvedGroups = groups.map((g) => ({
    files: g.fileIds
      .map((id) => filesById.get(id))
      .filter((f): f is FileRow => !!f),
    activeFileId: g.activeId,
  }));
  const treeActiveId = editorLike
    ? (groups[focusedIdx]?.activeId ?? null)
    : null;

  // The accepted overview and existing scoped read marker are the only
  // inputs to the opening context affordance. Do not seed or advance here.
  const openingSummary = overview && openChatKey
    ? overviewThreads(overview).find(thread => thread.key === openChatKey)?.summary
    : null;
  const openingBoundary = openChatKey
    ? openingReadBoundary(readRef.current[openChatKey], openingSummary)
    : null;

  // One ChatView element, used by whichever slot shows the conversation: the
  // full-width main pane (Chat section) or the collaboration dock. Never both,
  // so only one socket and one typing session are ever live.
  const chatPane = overviewOrg != null && selectedChatKey ? (
    <ChatView
      me={me}
      orgId={overviewOrg}
      viewerScope={overviewViewer}
      draftBank={chatDrafts}
      onSeen={onChatSeen}
      openingBoundary={openingBoundary}
      groupId={chatGroupId}
      groupScope={chatGroup?.scope}
      members={org.members}
      isAdmin={me.role === "admin" || me.role === "root"}
      target={chatTarget}
      groupName={chatGroup ? groupLabel(chatGroup) : undefined}
      groupMemberCount={
        chatGroup?.scope === "group" ? chatGroup.member_count : undefined
      }
      canClearGroup={
        me.role === "admin" ||
        me.role === "root" ||
        chatGroup?.created_by === myId
      }
      prefs={chatPrefs}
      onPrefsChange={setRawChatPrefs}
      alertMode={alertModeVisit && alertModeAvailable.has(selectedChatKey) ? {
        mode: alertModes.mode(alertModeVisit, selectedChatKey),
        setMode: setSelectedAlertMode,
      } : undefined}
    />
  ) : (
    <Center flex={1} role="status">Choose an available conversation.</Center>
  );

  const recentFiles = (recents[activeWsId ?? -1] ?? [])
    .map((id) => filesById.get(id))
    .filter((f): f is FileRow => !!f)
    .slice(0, 8);

  // Quick Open (Ctrl+P): every real file in the workspace, openable by name.
  const fileItems: PaletteItem[] = allFiles
    .filter((f) => !f.path.endsWith("/.keep") && f.path !== ".keep")
    .map((f) => {
      const spec = fileIcon(f.path);
      return {
        id: f.id,
        label: f.path,
        icon: <Icon as={spec.icon} color={spec.color} />,
        hue: spec.color,
        run: () => openFile(f),
      };
    });

  // People are addressable from the same field as files: picking one opens the
  // direct message with them.
  const peopleItems: PaletteItem[] = org.members
    .filter((m) => m.id !== myId)
    .map((m) => ({
      id: `dm-${m.id}`,
      label: m.name || m.email,
      hint: "person",
      keywords: `dm message ${m.email}`,
      icon: <Icon as={VscAccount} />,
      hue: "accent.cyan",
      run: () => {
        if (!compact) setSidebarCollapsed(false);
        setSettingsOpen(false);
        showMobileDetail();
        setChatTarget({ kind: "dm", userId: m.id });
        setSection("chat");
      },
    }));

  // Command Palette (Ctrl+Shift+P): app actions. New file/folder need the
  // Explorer mounted, so switch to it first, then act on the next tick.
  const goExplorerThen = (fn: () => void) => {
    setSettingsOpen(false);
    if (!compact) setSidebarCollapsed(false);
    setSection("explorer");
    showMobileList();
    setTimeout(fn, 0);
  };
  const showSection = (s: Section) => {
    setSettingsOpen(false);
    if (!compact) setSidebarCollapsed(false);
    setSection(s);
    showMobileList();
  };
  // Every command is colour-coded by what it touches, so the palette can be
  // scanned without reading it: violet for the workbench, cyan for people and
  // chat, green for transfers, amber for appearance, blue for settings.
  const commandItems: PaletteItem[] = [
    {
      id: "goto",
      label: "Go to File…",
      hint: "Ctrl+P",
      icon: <Icon as={VscSearch} />,
      hue: "brand.400",
      run: () => setPalette("files"),
    },
    ...(linkContext ? [{
      id: "open-file-link",
      label: "Open private file link…",
      keywords: "link document whiteboard resource",
      icon: <Icon as={VscLink} />,
      hue: "brand.400",
      run: () => links.showOpen(),
    }] : []),
    ...(linkContext && treeActiveId != null && filesById.has(treeActiveId) ? [{
      id: "copy-file-link",
      label: "Copy active file link…",
      keywords: "link share document whiteboard",
      icon: <Icon as={VscLink} />,
      hue: "brand.400",
      run: () => links.showCopy(filesById.get(treeActiveId)!),
    }] : []),
    {
      id: "settings",
      label: "Open Settings",
      hint: "Ctrl+,",
      icon: <Icon as={VscSettingsGear} />,
      hue: "state.info",
      run: () => setSettingsOpen(true),
    },
    {
      id: "theme",
      label: `Switch to ${colorMode === "dark" ? "light" : "dark"} theme`,
      keywords: "color mode dark light",
      icon: <Icon as={colorMode === "dark" ? FiSun : FiMoon} />,
      hue: "state.warn",
      run: toggleColorMode,
    },
    {
      id: "sidebar",
      label: "Toggle Sidebar",
      hint: "Ctrl+B",
      icon: <Icon as={VscLayoutSidebarLeft} />,
      hue: "brand.400",
      run: toggleSidebar,
    },
    {
      id: "newfile",
      label: "New File",
      icon: <Icon as={VscNewFile} />,
      hue: "spectral.400",
      run: () => goExplorerThen(() => treeRef.current?.startCreate("file")),
    },
    {
      id: "newfolder",
      label: "New Folder",
      icon: <Icon as={VscNewFolder} />,
      hue: "brand.400",
      run: () => goExplorerThen(() => treeRef.current?.startCreate("folder")),
    },
    {
      id: "newboard",
      label: "New Whiteboard",
      keywords: "draw sketch diagram excalidraw board shapes ideas",
      icon: <Icon as={VscEdit} />,
      hue: "state.warn",
      run: () => goExplorerThen(() => treeRef.current?.startCreate("board")),
    },
    {
      id: "upload",
      label: "Upload Files…",
      icon: <Icon as={VscCloudUpload} />,
      hue: "state.ok",
      run: () => requestUpload(""),
    },
    {
      id: "newgroup",
      label: "New Group",
      icon: <Icon as={VscOrganization} />,
      hue: "accent.cyan",
      run: newGroup,
    },
    {
      id: "split",
      label: "Split Editor Right",
      icon: <Icon as={VscSplitHorizontal} />,
      hue: "brand.400",
      run: () => splitGroup(focusedIdx),
    },
    {
      id: "explorer",
      label: "Show Explorer",
      keywords: "files tree",
      icon: <Icon as={VscFiles} />,
      hue: "brand.400",
      run: () => showSection("explorer"),
    },
    {
      id: "chat",
      label: "Show Chat",
      keywords: "messages dm",
      icon: <Icon as={VscComment} />,
      hue: "accent.cyan",
      run: () => showSection("chat"),
    },
    ...(invitationScope ? [{
      id: "group-invitations",
      label: "Group invitations",
      keywords: "invite team join",
      icon: <Icon as={VscMail} />,
      hue: "accent.cyan",
      run: openInvitationInbox,
    }] : []),
    {
      id: "collapse",
      label: "Collapse All Folders",
      icon: <Icon as={VscFoldDown} />,
      hue: "state.info",
      run: () => setCollapsed(new Set(allFolderPaths(allFiles))),
    },
    {
      id: "signout",
      label: "Sign Out",
      icon: <Icon as={VscSignOut} />,
      hue: "state.bad",
      run: logoutWithDraftPurge,
    },
  ];

  // There is no window-wide header: its contents moved into the rail (the
  // always-visible you-controls) and the top of the side panel (context).
  // The Explorer header describes its actual admitted file project. A DM or
  // another space's chat never renames or replaces that project.
  const chromeGroup = section === "chat"
    ? (chatTarget.kind === "group" ? chatGroup : undefined)
    : (activeWs ? org.groups.find(g => g.id === activeWs.group_id) : activeGroup);
  const chrome: ChromeProps = {
    me,
    members: org.members,
    myId,
    activeGroupId: chromeGroup?.id ?? null,
    groupName: chromeGroup ? groupLabel(chromeGroup) : null,
    detail: ws?.workspace.group_id === chromeGroup?.id && activeWs?.id === ws?.workspace.id ? ws : null,
    groups: org.groups,
    workspaces: org.workspaces,
    onSelectGroup: section === "chat" ? selectGroupChat : selectGroup,
    onSelectWorkspace: selectWorkspace,
    onNewGroup: newGroup,
    onNewWorkspace: newWorkspaceInGroup,
    // The switcher rows carry the same menus the sidebar list used to, so the
    // panel body can be nothing but files.
    renderGroupMenu: (g) => {
      const isPersonal = g.scope === "personal";
      const label = groupLabel(g);
      return (
        <Menu placement="right-start" closeOnSelect={false}>
          <MenuButton
            as={IconButton}
            aria-label={`${label} actions`}
            icon={<VscEllipsis />}
            size="xs"
            variant="ghost"
            color="ink.subtle"
            _hover={{ color: "ink.base", bg: "surface.active" }}
            onClick={(e: React.MouseEvent) => e.stopPropagation()}
          />
          <MenuList minW="190px">
            <MenuItem
              icon={<Icon as={VscAdd} fontSize="15px" />}
              onClick={() => newWorkspaceInGroup(g.id)}
            >
              New project
            </MenuItem>
            {g.scope !== "group" && (
              <MenuItem icon={<Icon as={VscAccount} fontSize="15px" />} onClick={() => openMembers(g)}>
                Who can access…
              </MenuItem>
            )}
            {!isPersonal && (
              <>
                {(me.role === "root" || me.role === "admin" || g.created_by === myId) &&
                  <MenuItem icon={<Icon as={VscEdit} fontSize="15px" />} onClick={() => renameGroup(g)}>Rename</MenuItem>}
                {g.scope === "group" && (
                  <MenuItem icon={<Icon as={VscAccount} fontSize="15px" />}
                    onClick={() => openMembers(g)}>
                    {canManageGroup(g) ? "Manage members…" : "Members…"}
                  </MenuItem>
                )}
                {(me.role === "root" || me.role === "admin" || g.created_by === myId) && (
                  <>
                    <MenuDivider />
                    <MenuItem color="state.bad" _hover={{ bg: "state.badTint", color: "state.bad" }}
                      _focus={{ bg: "state.badTint", color: "state.bad" }}
                      icon={<Icon as={VscTrash} fontSize="15px" />} onClick={() => deleteGroup(g)}>
                      Delete group
                    </MenuItem>
                  </>
                )}
              </>
            )}
          </MenuList>
        </Menu>
      );
    },
    renderWorkspaceMenu: (w) => {
      const count = fileClipboard?.items.length ?? 0;
      return (
        <Menu placement="right-start" closeOnSelect={false}>
          <MenuButton
            as={IconButton}
            aria-label={`${w.name} actions`}
            icon={<VscEllipsis />}
            size="xs"
            variant="ghost"
            color="ink.subtle"
            _hover={{ color: "ink.base", bg: "surface.active" }}
            onClick={(e: React.MouseEvent) => e.stopPropagation()}
          />
          <MenuList minW="210px">
            {count > 0 && (
              <MenuItem
                icon={<Icon as={VscFiles} fontSize="15px" />}
                onClick={() => void pasteIntoWorkspace(w.id).catch(() => {})}
              >
                Paste {count} {count === 1 ? "file" : "files"} here
              </MenuItem>
            )}
            <MenuItem
              icon={<Icon as={VscCloudUpload} fontSize="15px" />}
              onClick={() => requestImportZip(w.id)}
            >
              Import ZIP…
            </MenuItem>
            {canManageWorkspace(w) && (
              <>
                <MenuDivider />
                <MenuItem
                  icon={<Icon as={VscEdit} fontSize="15px" />}
                  onClick={() => renameWorkspace(w)}
                >
                  Rename
                </MenuItem>
                {org.groups.some(g => g.id === w.group_id && g.scope !== "personal") &&
                  <MenuItem icon={<Icon as={VscAccount} fontSize="15px" />}
                    onClick={() => openWorkspaceOwner(w)}>Transfer ownership…</MenuItem>}
                <MenuItem
                  icon={<Icon as={VscFolderOpened} fontSize="15px" />}
                  onClick={() => chooseWorkspaceAction("group", w)}
                >
                  Move to group…
                </MenuItem>
                <MenuItem
                  icon={<Icon as={VscFiles} fontSize="15px" />}
                  onClick={() => chooseWorkspaceAction("merge", w)}
                >
                  Merge into…
                </MenuItem>
                <MenuItem
                  color="state.bad"
                  _hover={{ bg: "state.badTint", color: "state.bad" }}
                  _focus={{ bg: "state.badTint", color: "state.bad" }}
                  icon={<Icon as={VscTrash} fontSize="15px" />}
                  onClick={() => deleteWorkspace(w)}
                >
                  Delete
                </MenuItem>
              </>
            )}
          </MenuList>
        </Menu>
      );
    },
    onSettings: () => setSettingsOpen(true),
    onGroupInvitations: invitationScope ? openInvitationInbox : undefined,
    colorMode,
    toggleColorMode,
    onLogout: logoutWithDraftPurge,
    onExit,
    overview,
    viewedChatKey: viewedOverviewKey(overview, openChatKey, readRef.current),
    notifInApp: notifPrefs.inApp,
    notificationScopeKey,
    onChatNavigate: openNotification,
  };

  return (
    <Flex h="100vh" sx={{ "@supports (height: 100dvh)": { height: "100dvh" } }}
      direction="column" overflow="hidden" bg="surface.bg" color="ink.base">
      {fileProblem && section === "explorer" && !settingsOpen && (
        <Flex px={3} py={1} gap={2} align="center" justify="space-between" flexShrink={0} bg="surface.panel">
          <Text role="status" fontSize="sm">
            {fileProblem === "denied" ? "Workspace files are no longer available."
              : ws ? "Couldn’t refresh files. Showing the last file list."
              : "Couldn’t load workspace files."}
          </Text>
          <Button size="sm" flexShrink={0} onClick={loadWs}>Retry file list</Button>
        </Flex>
      )}
      <Flex flex={1} minH={0} overflow="hidden">
      {/* Keep notification history mounted when compact detail hides the rail. */}
      <Box display={!compact || listVisible ? "contents" : "none"}>
      <ActivityBar
        section={section}
        brand={
          <Tooltip label={`Search ${BRAND.name} (Ctrl+K)`} placement="right" openDelay={400}>
            <Box
              as="button"
              display="flex"
              flexShrink={0}
              aria-label={`Search ${BRAND.name}`}
              onClick={() => setPalette("all")}
            >
              <Logo size={24} glow={false} />
            </Box>
          </Tooltip>
        }
        spaceSwitcher={<SpaceSwitcher {...chrome} />}
        actions={<RailActions {...chrome} />}
        onSelect={(s) => {
          if (compact) {
            showSection(s);
          } else if (settingsOpen) {
            setSettingsOpen(false);
            setSection(s);
            setSidebarCollapsed(false);
          } else if (s === section) {
            // Clicking the active icon toggles the side panel, like VS Code.
            setSidebarCollapsed((c) => !c);
          } else {
            setSection(s);
            setSidebarCollapsed(false);
          }
        }}
        chatCount={chatUnreadCount}
      />
      </Box>

      {/* Side panel — Explorer, or Chat */}
      <Flex
        as="nav"
        id="workspace-navigation"
        aria-label={section === "chat" ? "Conversations" : "Files"}
        ref={navRef}
        tabIndex={-1}
        display={listVisible ? "flex" : "none"}
        w={compact ? undefined : `${sidebarW}px`}
        flex={compact ? 1 : undefined}
        minW={0}
        flexShrink={0}
        direction="column"
        bg="surface.panel"
        borderRight="1px solid"
        borderColor="surface.border"
        overflow="hidden"
      >
        <Flex direction="column" px={3} py={2} gap={0.5} flexShrink={0}
          borderBottom="1px solid" borderColor="surface.border">
          {org.org?.name && <Text fontSize="11px" color="ink.muted" isTruncated
            title={`Organization: ${org.org.name}`}>Organization · {org.org.name}</Text>}
          {section === "explorer" ? <>
            <Text fontSize="xs" color="ink.muted" isTruncated
              title={chrome.groupName ?? undefined}>
              {chrome.groupName ? `Space · ${chrome.groupName}` : "Select a space"}
            </Text>
            <Flex align="center" gap={1} minW={0}>
              <Text fontSize="xs" color="ink.muted">Project</Text>
              <ProjectSwitcher {...chrome} />
            </Flex>
          </> : <Text fontSize="sm" fontWeight={650}>Conversations</Text>}
        </Flex>
        {compact && listVisible && (
          <Button variant="ghost" size="sm" minH="44px" flexShrink={0} alignSelf="stretch"
            justifyContent="space-between" px={3} rightIcon={<VscChevronRight />}
            aria-controls="workspace-detail" isDisabled={section === "chat" && !selectedChatKey}
            onClick={showMobileDetail}>
            {section === "chat" ? "Open current conversation" : "Open editor"}
          </Button>
        )}

        {section === "chat" ? (
          <Flex direction="column" flex={1} minH={0}>
            {/* The chat sidebar is the conversation list itself (personal /
                groups / org / DMs). */}
            <ChatChannels
              me={me}
              groups={org.groups}
              activeGroupId={chatGroupId}
              groupThreads={groupThreads}
              members={org.members}
              target={chatTarget}
              onSelect={(target) => { setChatTarget(target); showMobileDetail(); }}
              onSelectGroup={selectGroupChat}
              dmUnread={dmUnread}
              dmPreview={dmPreview}
              draftPresence={{ source: chatDrafts.presence, context: draftContext }}
              dmAt={
                overview?.dms
                  ? Object.fromEntries(
                      overview.dms.map((d) => [d.peer_id, d.at]),
                    )
                  : undefined
              }
              presence={presence}
              prefs={chatPrefs}
              onPrefsChange={setRawChatPrefs}
            />
          </Flex>
        ) : (
          <Box flex={1} overflowY="auto" pb={2}>

            {activeWs && (
              <>
                <PanelHeader
                  title="Explorer"
                  icon={VscFiles}
                  hue="brand.400"
                  actions={
                    <>
                      <Tooltip label="New file" openDelay={400}>
                        <PanelIconButton
                          aria-label="New file"
                          icon={<VscNewFile />}
                          color="brand.400"
                          onClick={() => treeRef.current?.startCreate("file")}
                        />
                      </Tooltip>
                      <Tooltip label="New folder" openDelay={400}>
                        <PanelIconButton
                          aria-label="New folder"
                          icon={<VscNewFolder />}
                          color="brand.400"
                          onClick={() => treeRef.current?.startCreate("folder")}
                        />
                      </Tooltip>
                      <Tooltip label="New whiteboard" openDelay={400}>
                        <PanelIconButton
                          aria-label="New whiteboard"
                          icon={<VscEdit />}
                          color="state.warn"
                          onClick={() => treeRef.current?.startCreate("board")}
                        />
                      </Tooltip>
                      <Tooltip label="Upload" openDelay={400}>
                        <Menu placement="bottom-end">
                          <MenuButton
                            as={PanelIconButton}
                            aria-label="Upload"
                            icon={<VscCloudUpload />}
                            color="state.ok"
                          />
                          <MenuList
                            minW="175px"
                            bg="surface.raised"
                            borderColor="surface.border"
                            boxShadow="pop"
                            fontSize="13px"
                            py="4px"
                          >
                            <MenuItem
                              icon={
                                <Icon
                                  as={VscCloudUpload}
                                  fontSize="16px"
                                  color="ink.muted"
                                />
                              }
                              fontSize="13px"
                              borderRadius="sm"
                              onClick={() => requestUpload("")}
                            >
                              Upload files…
                            </MenuItem>
                            <MenuItem
                              icon={<Icon as={VscFolderOpened} fontSize="16px" color="ink.muted" />}
                              fontSize="13px"
                              borderRadius="sm"
                              onClick={() => requestUploadFolder("")}
                            >
                              Upload folders…
                            </MenuItem>
                            <MenuItem
                              icon={<Icon as={VscCloudUpload} fontSize="16px" color="ink.muted" />}
                              fontSize="13px"
                              borderRadius="sm"
                              onClick={() => requestImportZip(activeWs.id)}
                            >
                              Import ZIP…
                            </MenuItem>
                          </MenuList>
                        </Menu>
                      </Tooltip>
                      <Tooltip
                        label="Download workspace (.zip)"
                        openDelay={400}
                      >
                        <PanelIconButton
                          aria-label="Download workspace as zip"
                          icon={<VscCloudDownload />}
                          color="state.info"
                          onClick={() =>
                            api
                              .downloadWorkspaceZip(activeWs.id, activeWs.name)
                              .catch(() =>
                                toast({
                                  title: "Workspace export failed",
                                  status: "error",
                                  duration: 4000,
                                }),
                              )
                          }
                        />
                      </Tooltip>
                      {linkContext && (
                        <Tooltip label="Open private file link" openDelay={400}>
                          <PanelIconButton aria-label="Open private file link" icon={<VscLink />} onClick={() => links.showOpen()} />
                        </Tooltip>
                      )}
                      <Tooltip label="Refresh files" openDelay={400}>
                        <PanelIconButton
                          aria-label="Refresh file list"
                          icon={<VscRefresh />}
                          color="accent.cyan"
                          onClick={() => loadWs()}
                        />
                      </Tooltip>
                      <Tooltip label="Collapse all" openDelay={400}>
                        <PanelIconButton
                          aria-label="Collapse all folders"
                          icon={<VscCollapseAll />}
                          onClick={() => {
                            const folders = allFolderPaths(allFiles);
                            const allCollapsed =
                              folders.length > 0 &&
                              folders.every((p) => collapsed.has(p));
                            setCollapsed(
                              allCollapsed ? new Set() : new Set(folders),
                            );
                          }}
                        />
                      </Tooltip>
                    </>
                  }
                />
                <Box px={2}>
                  {/* Selection and context menus belong to one workspace. */}
                  {ws && <FileTree
                    key={activeWs.id}
                    ref={treeRef}
                    files={allFiles}
                    workspaceId={activeWs.id}
                    rootName={activeWs.name}
                    activeFileId={treeActiveId}
                    collapsed={collapsed}
                    onToggle={toggleFolder}
                    onOpen={openFile}
                    onCopyLink={linkContext ? links.showCopy : undefined}
                    onDownload={(f) => api.downloadFile(f).catch(fail)}
                    onDownloadMany={(files, name) =>
                      api.downloadFilesZip(files.map((f) => f.id), name).catch(fail)
                    }
                    onDelete={deleteFiles}
                    onMove={movePath}
                    onTransfer={(mode, items, conflict) => transferInto(activeWs.id, mode, items, conflict)}
                    clipboard={fileClipboard}
                    onClipboardChange={setFileClipboard}
                    onCreate={createPath}
                    onUpload={requestUpload}
                    onUploadFolder={requestUploadFolder}
                    onUploadFiles={uploadFiles}
                  />}
                  {!ws && !fileProblem && <Text role="status" fontSize="xs" px={2} py={2}>Loading files…</Text>}
                  {ws && !fileProblem && allFiles.length === 0 && (
                    <Text fontSize="xs" color="ink.subtle" px={2} py={2}>
                      No files yet. Right-click, use the buttons above, or drop
                      files here.
                    </Text>
                  )}
                </Box>
              </>
            )}
          </Box>
        )}
      </Flex>

      {/* Draggable edge to resize the sidebar. The hairline it needs is already
          the sidebar's own border, so the grabber stays invisible until you are
          about to use it — a permanent grey bar reads as part of the layout. */}
      {!compact && !sidebarCollapsed && (
        <Box
          w="5px"
          flexShrink={0}
          cursor="col-resize"
          bg="transparent"
          transition="background 0.12s var(--cx-ease-soft)"
          _hover={{ bg: "accent.tint" }}
          onMouseDown={startSidebarDrag}
        />
      )}

      {/* Main pane — the editor, or the full-width chat when it is the section */}
      <Flex id="workspace-detail" display={!compact ? "contents" : detailVisible ? "flex" : "none"}
        direction="column" flex={1} minW={0} minH={0}>
      {compact && detailVisible && (
        <Button ref={backRef} variant="ghost" size="sm" minH="44px" flexShrink={0}
          alignSelf="stretch" justifyContent="flex-start" px={3} leftIcon={<VscArrowLeft />}
          aria-controls="workspace-navigation" onClick={showMobileList}>
          {section === "chat" ? "Back to conversations" : "Back to files"}
        </Button>
      )}
      {section === "chat" && !settingsOpen ? (
        detailVisible ? chatPane : null
      ) : (
        <>
          <EditorPane
            groups={resolvedGroups}
            workspaceFiles={activeWsId === ws?.workspace.id ? allFiles : []}
            focused={focusedIdx}
            userLabel={me.name || me.email}
            canManage={canManage}
            onSelectTab={selectTab}
            onCloseTab={closeTab}
            onFocusGroup={focusGroup}
            onSplit={splitGroup}
            onReorder={reorderTab}
            onMoveTab={moveTab}
            onOpenInGroup={openInGroup}
            onSplitFile={splitFile}
            settingsActive={settingsOpen}
            settingsNode={
              <Settings
                me={me}
                desktopNotificationScope={desktopNotificationScope}
                onClose={() => setSettingsOpen(false)}
                onUpdated={() => onUpdated?.()}
              />
            }
            onCloseSettings={() => setSettingsOpen(false)}
            recents={recentFiles}
            onOpenFile={openFile}
            onSearch={() => setPalette("all")}
            sidebarOpen={listVisible}
            onToggleSidebar={toggleSidebar}
          />
        </>
      )}
      </Flex>

      <PromptModal
        isOpen={!!prompt}
        title={prompt?.title ?? ""}
        label={prompt?.label}
        initial={prompt?.initial}
        cta={prompt?.cta}
        onSubmit={(v) => prompt?.onSubmit(v)}
        onClose={() => setPrompt(null)}
      />
      <ConfirmModal
        isOpen={!!confirm}
        title={confirm?.title ?? ""}
        body={confirm?.body ?? ""}
        cta={confirm?.cta}
        onConfirm={() => confirm?.onConfirm()}
        onClose={() => setConfirm(null)}
      />
      <AlertDialog
        isOpen={!!workspaceAction}
        leastDestructiveRef={dialogRef}
        onClose={() => setWorkspaceAction(null)}
        isCentered
      >
        <AlertDialogOverlay bg="blackAlpha.600">
          <AlertDialogContent bg="surface.panel" border="1px solid" borderColor="surface.border" mx={4}>
            <AlertDialogHeader fontSize="md">
              {workspaceAction?.kind === "merge" ? "Merge into workspace" : "Move to group"}
            </AlertDialogHeader>
            <AlertDialogBody>
              <Text fontSize="sm" color="ink.muted" mb={3}>
                From “{workspaceAction?.source.name}”. Files with the same name
                will be numbered, never overwritten.
              </Text>
              <Select
                value={workspaceAction?.targetId ?? ""}
                onChange={(e) => setWorkspaceAction((a) => a && ({ ...a, targetId: Number(e.target.value) }))}
                bg="surface.raised"
              >
                {workspaceAction?.options.map((target) => (
                  <option key={target.id} value={target.id}>{target.label}</option>
                ))}
              </Select>
            </AlertDialogBody>
            <AlertDialogFooter gap={2}>
              <Button variant="ghost" onClick={() => setWorkspaceAction(null)}>Cancel</Button>
              <Button onClick={confirmWorkspaceAction}>Continue…</Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialogOverlay>
      </AlertDialog>
      {links.intent && linkContext && (
        <StableResourceLinks key={links.intent.id} context={linkContext} isCurrent={linkScopeCurrent}
          intent={links.intent} onClose={links.close} onNavigate={navigateLinkedFile} />
      )}
      <CommandPalette
        isOpen={palette !== null}
        onClose={() => setPalette(null)}
        placeholder={
          palette === "commands"
            ? "Type a command…"
            : palette === "all"
              ? "Search files, people and commands…"
              : "Search files by name…"
        }
        items={
          palette === "commands"
            ? commandItems
            : palette === "all"
              ? [...fileItems, ...peopleItems, ...commandItems]
              : fileItems
        }
      />

      {groupDraft && groupDraft.orgId === overviewOrg && groupDraft.email === me.email && groupDraft.role === me.role &&
        groupDraft.actorId === (overviewMember?.id ?? null) && <NewGroupDialog scope={groupDraft} close={() => setGroupDraft(null)}
          refresh={loadOrg} select={(id, fresh) => {
            if (section === "chat") selectGroupChat(id, fresh);
            else selectGroup(id, fresh);
            toast({ title: "Group created", status: "success", duration: 2000 });
          }} />}

      {projectDraft && projectDraft.orgId === overviewOrg && projectDraft.email === me.email && projectDraft.role === me.role &&
        projectDraft.actorId === (me.role === "root" ? null : overviewMember?.id ?? null) && sameProjectScope(projectDraft, org) &&
        <NewProjectDialog key={JSON.stringify(projectDraft)} scope={projectDraft} close={() => setProjectDraft(null)}
          refresh={loadOrg} select={id => {
            selectWorkspace(id);
            showMobileDetail();
            toast({ title: "Project created", status: "success", duration: 2000 });
          }} />}

      {invitationInbox && invitationInbox.incarnation === invitationIncarnation.current &&
        sameInvitationInbox(invitationInbox.scope, invitationScope) && (
          <Modal isOpen onClose={() => setInvitationInbox(null)} size="md" isCentered scrollBehavior="inside">
            <ModalOverlay bg="blackAlpha.600" />
            <ModalContent bg="surface.panel" border="1px solid" borderColor="surface.border" mx={4}>
              <ModalHeader fontSize="md">Invitation inbox</ModalHeader>
              <ModalCloseButton />
              <ModalBody maxH="60dvh" overflowY="auto">
                <GroupInvitationsPanel key={JSON.stringify(invitationInbox)} scope={invitationInbox.scope}
                  onAccepted={() => void refreshAcceptedInvitation(invitationInbox)} />
              </ModalBody>
              <ModalFooter><Button size="sm" onClick={() => setInvitationInbox(null)}>Done</Button></ModalFooter>
            </ModalContent>
          </Modal>
      )}

      {ownerVisit && ownerVisit.orgId === overviewOrg && ownerVisit.actorEmail === me.email &&
        ownerVisit.actorRole === me.role && ownerVisit.actorId === (me.role === "root" ? null : myId) &&
        org.workspaces.some(w => w.id === ownerVisit.workspaceId && w.group_id === ownerVisit.groupId) && (
          <WorkspaceOwnerDialog key={JSON.stringify(ownerVisit)} scope={ownerVisit}
            onClose={() => setOwnerVisit(null)}
            onRefresh={() => void loadOrg().catch(fail)} />
      )}

      {membershipVisit && membershipVisit.scope.orgId === overviewOrg &&
        membershipVisit.scope.actorEmail === me.email &&
        membershipVisit.scope.actorRole === me.role &&
        org.groups.some(g => g.id === membershipVisit.scope.groupId && g.scope === membershipVisit.group.scope) && (
          <GroupMembershipDialog
            key={JSON.stringify(membershipVisit.scope)}
            groupName={membershipVisit.group.name}
            groupScope={membershipVisit.group.scope}
            scope={membershipVisit.scope}
            onClose={() => setMembershipVisit(null)}
            onChanged={detail => membershipChanged(membershipVisit.scope, detail)}
            onLeft={membershipAccessRemoved}
          />
      )}
      </Flex>
    </Flex>
  );
}

function TopStrip({
  onLogout,
  onExit,
  colorMode,
  toggleColorMode,
}: {
  onLogout: () => void;
  onExit?: () => void;
  colorMode: string;
  toggleColorMode: () => void;
}) {
  return (
    <HStack
      px={4}
      h={12}
      borderBottom="1px solid"
      borderColor="surface.border"
      bg="surface.panel"
    >
      {onExit && (
        <IconButton
          aria-label="Back"
          icon={<VscArrowLeft />}
          size="sm"
          variant="ghost"
          onClick={onExit}
        />
      )}
      <Box flex={1} />
      <IconButton
        aria-label="Toggle color mode"
        icon={colorMode === "dark" ? <FiSun /> : <FiMoon />}
        size="sm"
        variant="ghost"
        color="ink.muted"
        onClick={toggleColorMode}
      />
      <IconButton
        aria-label="Sign out"
        icon={<VscSignOut />}
        size="sm"
        variant="ghost"
        color="ink.muted"
        onClick={onLogout}
      />
    </HStack>
  );
}

export default WorkspaceApp;
