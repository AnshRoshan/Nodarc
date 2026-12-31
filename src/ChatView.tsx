import {
  Avatar,
  Box,
  Button,
  Center,
  Flex,
  HStack,
  Icon,
  IconButton,
  Menu,
  MenuButton,
  MenuDivider,
  MenuItem,
  MenuList,
  type MenuListProps,
  type MenuProps,
  Portal,
  Spinner,
  Text,
  Textarea,
  Tooltip,
  useDisclosure,
  useToast,
} from "@chakra-ui/react";
import { keyframes } from "@emotion/react";
import {
  ChangeEvent,
  ClipboardEvent,
  FormEvent,
  Fragment,
  KeyboardEvent,
  MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  LuCopy,
  LuDownload,
  LuFileText,
  LuImage,
  LuMic,
  LuPaperclip,
  LuPause,
  LuPencil,
  LuPlay,
  LuSend,
  LuSmilePlus,
  LuSquare,
  LuTrash2,
} from "react-icons/lu";
import {
  VscArrowDown,
  VscCheck,
  VscClearAll,
  VscClose,
  VscComment,
  VscEllipsis,
  VscFile,
  VscOpenPreview,
  VscSearch,
  VscReply,
} from "react-icons/vsc";
import ReactMarkdown, { Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { CHAT_AUDIO_RE as AUDIO_RE, formatChatAttachment, isChatAttachmentLocator, singleChatAttachment } from "./chatAttachmentMarkdown";
import { createChatAttachmentBatch } from "./chatAttachmentBatch";
import { createConversationClearGuard, createMessageDeliveryGuard, discardHistoryAfterFreshRead } from "./chatMessageDelivery";
import { createChatCopyAction, type ChatCopyPhase } from "./chatCopyAction";
import { bindMessageMenuTabDismiss } from "./messageMenuTabDismiss";
import { measureMessageMenuRoom, measureAnchoredMessageMenuRoom, MESSAGE_MENU_GUTTER, MESSAGE_MENU_INSET,
  type AnchoredMessageMenuRoom, type MessageMenuRect, type MessageMenuRoom } from "./messageMenuBoundary";
import { firstNewLoadedMessage, type OpeningReadBoundary } from "./chatOpeningAnchor";
import { insertComposerEmoji } from "./chatComposerEmoji";
import ChatAvatar from "./ChatAvatar";
import ConversationAlertControl from "./ConversationAlertControl";
import type { ConversationAlertMode } from "./conversationAlertMutes";
import ChatImagePreviewDialog from "./ChatImagePreviewDialog";
import { currentSingleImage, loadedPreviewImage, type ChatImageReference } from "./chatImagePreview";
import type { ChatHistoryScope } from "./chatHistoryPagination";
import LoadedConversationFiles from "./LoadedConversationFiles";
import LoadedConversationReplies from "./LoadedConversationReplies";
import { loadedReplyTargetRow } from "./chatLoadedReplyIndex";
import { loadedChatFileRow } from "./chatLoadedFileIndex";
import ConversationSearch from "./ConversationSearch";
import ReplyOriginalDialog, { type ReplyOriginalReference } from "./ReplyOriginalDialog";
import ReactionOverflow from "./ReactionOverflow";
import type { ChatDraftBank, ChatDraftLease, DraftRetention } from "./chatDraftBank";
import { createReactionMutationGuard } from "./reactionMutationGuard";
import { sameReactionSnapshot, usesReactionPages } from "./reactionOverflowController";
import { bindVoiceNoteExit, createVoiceNoteCapture } from "./voiceNoteCapture";
import { useConversationTools } from "./useConversationTools";
import { createChatReplySender } from "./chatReplyClient";
import { replyBodyFitsWire, replyParentId } from "./chatReplySender";
import { composeChatBody, MAX_CHAT_MESSAGE_BYTES } from "./chatMessageBudget";
import { ChatTarget } from "./ChatChannels";
import { makeChatMentionPlugin } from "./chatMentionRender";
import { mentionAt, mentionChoices, replaceMention } from "./chatMentionComposer";
import type { MentionQuery } from "./chatMentionComposer";
import { chatAccessLost, chatSessionKey, createChatReadFence } from "./chatSessionScope";
import { ConfirmModal } from "./Dialogs";
import GroupAgentPanel from "./GroupAgentPanel";
import GroupPinsPanel, { GroupPinMessageItem, GroupPinsToggle } from "./GroupPinsPanel";
import DirectDmTransferControl from "./DirectDmTransferControl";
import { resolveDirectDmPanelScope } from "./directDmPanelState";
import { useGroupPins } from "./useGroupPins";
import { CreatePollButton, PollCard } from "./GroupPoll";
import * as api from "./api";
import { ChatMessage, Me, Member, Presence } from "./api";
import {
  chatRepositoryReferences,
  githubReferenceContext,
} from "./chatRepositoryReferences";
import GithubReferenceLink from "./GithubReferenceLink";
import { KeyHint } from "./ui";

// Quick-reaction palette shown in the "add reaction" menu.
const PRESET_EMOJI = ["👍", "❤️", "😄", "🎉", "🙏", "👀"];

// Richer palette for the input's emoji picker.
const INPUT_EMOJI = [
  ["😀", "Grinning face"],
  ["😂", "Face with tears of joy"],
  ["😊", "Smiling face with smiling eyes"],
  ["🥰", "Smiling face with hearts"],
  ["😎", "Smiling face with sunglasses"],
  ["🤔", "Thinking face"],
  ["👍", "Thumbs up"],
  ["👏", "Clapping hands"],
  ["🙏", "Folded hands"],
  ["🔥", "Fire"],
  ["🎉", "Party popper"],
  ["❤️", "Red heart"],
  ["😢", "Crying face"],
  ["😅", "Grinning face with sweat"],
  ["🤯", "Exploding head"],
  ["🙌", "Raising hands"],
  ["💯", "Hundred points"],
  ["✨", "Sparkles"],
] as const;

// ----- chat preferences (local per-user) -----
export type WallpaperId = "none" | "ocean" | "aurora" | "mist";

export type ChatPrefs = {
  wallpaper: WallpaperId;
  fontSize: "sm" | "md" | "lg";
  enterToSend: boolean;
};

export const DEFAULT_PREFS: ChatPrefs = {
  wallpaper: "none",
  fontSize: "md",
  enterToSend: true,
};

// Three one-click photo wallpapers shipped from /public — kept small enough to
// load instantly, and dark enough / soft enough that message bubbles stay
// readable on top. `color` is the fallback shown while the image loads.
export type WallpaperDef = {
  label: string;
  color?: string;
  url?: string; // undefined => clean, no-image background
};

export const WALLPAPERS: Record<WallpaperId, WallpaperDef> = {
  none: { label: "Clean" },
  ocean: {
    label: "Watercolor",
    color: "#f1d9d2",
    url: "/wallpaper-watercolor.jpg",
  },
  aurora: {
    label: "Twilight",
    color: "#39343e",
    url: "/wallpaper-twilight.jpg",
  },
  mist: {
    label: "Midnight",
    color: "#08181e",
    url: "/wallpaper-midnight.jpg",
  },
};

export const WALLPAPER_IDS = Object.keys(WALLPAPERS) as WallpaperId[];

const FONT_SIZES: Record<ChatPrefs["fontSize"], string> = {
  sm: "12.5px",
  md: "14px",
  lg: "16px",
};

export const FONT_LABELS: Record<ChatPrefs["fontSize"], string> = {
  sm: "Small",
  md: "Medium",
  lg: "Large",
};

// Animated three-dot typing indicator (WhatsApp-style).
const typingDot = keyframes`
  0%, 60%, 100% { transform: translateY(0); opacity: 0.35; }
  30% { transform: translateY(-3px); opacity: 1; }
`;

// New messages gently rise into place.
const msgIn = keyframes`
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
`;

// Recording indicator pulse (voice notes).
const pulseKey = keyframes`
  0%, 100% { opacity: 1; }
  50% { opacity: 0.25; }
`;

// Voice-note waveform bars gently scale while the note is playing.
const waveKey = keyframes`
  0%, 100% { transform: scaleY(0.4); }
  50% { transform: scaleY(1); }
`;

function relTime(unix: number) {
  if (!unix) return "a while ago";
  const s = Math.max(0, Math.floor(Date.now() / 1000) - unix);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// Stable colour per author for their avatar.
function hueOf(s: string) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return h;
}

// Quick reactions are real menu items, so a keyboard can reach the same
// choices as touch and pointer users without opening a nested popup.
function ReactionItems({ onPick, disabled }: { onPick: (emoji: string) => void; disabled?: boolean }) {
  return (
    <Box role="presentation" display="grid" gridTemplateColumns="repeat(6, minmax(0, 1fr))">
      {PRESET_EMOJI.map((emoji) => (
        <MenuItem
          key={emoji}
          type="button"
          aria-label={`React with ${emoji}`}
          title={`React with ${emoji}`}
          data-quick-reaction=""
          isDisabled={disabled}
          justifyContent="center"
          px={0}
          py={1}
          fontSize="lg"
          borderRadius="md"
          onClick={() => onPick(emoji)}
        >
          {emoji}
        </MenuItem>
      ))}
    </Box>
  );
}

type ActiveMessageMenuLayout = {
  messageId: number; trigger: HTMLElement; boundary: HTMLDivElement;
  anchor: MessageMenuRect; room: AnchoredMessageMenuRoom;
};
function messageMenuViewport(): MessageMenuRect {
  const visual=window.visualViewport;
  if(visual)return {left:visual.offsetLeft,top:visual.offsetTop,
    right:visual.offsetLeft+visual.width,bottom:visual.offsetTop+visual.height};
  return {left:0,top:0,right:window.innerWidth,bottom:window.innerHeight};
}
function messageMenuPane(boundary:HTMLDivElement):MessageMenuRect {
  const rect=boundary.getBoundingClientRect(),left=rect.left+boundary.clientLeft,top=rect.top+boundary.clientTop;
  return {left,top,right:left+boundary.clientWidth,bottom:top+boundary.clientHeight};
}
function measureActiveMessageMenu(messageId:number,trigger:HTMLElement,boundary:HTMLDivElement):ActiveMessageMenuLayout|null {
  if(!trigger.isConnected||!boundary.contains(trigger))return null;
  const pane=messageMenuPane(boundary);
  const {left:anchorLeft,right,top:anchorTop,bottom}=trigger.getBoundingClientRect();
  const anchor={left:anchorLeft,right,top:anchorTop,bottom};
  const coarse=window.matchMedia("(hover: none), (any-pointer: coarse)").matches;
  return {messageId,trigger,boundary,anchor,room:measureAnchoredMessageMenuRoom(pane,anchor,messageMenuViewport(),coarse)};
}
function sameMessageMenuLayout(a:ActiveMessageMenuLayout,b:ActiveMessageMenuLayout) {
  return a.messageId===b.messageId&&a.trigger===b.trigger&&a.boundary===b.boundary&&
    a.anchor.left===b.anchor.left&&a.anchor.right===b.anchor.right&&a.anchor.top===b.anchor.top&&a.anchor.bottom===b.anchor.bottom&&
    a.room.width===b.room.width&&a.room.height===b.room.height&&a.room.usable===b.room.usable&&a.room.side===b.room.side;
}

// Chakra's own menu keydown handler prevents Tab without closing. Bind
// the capture handler to the actual portalled MenuList node, not the window
// or document, so only this open message menu receives the dismissal.
function MessageMenuList({ open, dismiss, reposition, room, ...props }: MenuListProps & {
  open: boolean;
  dismiss: () => void;
  reposition?: () => void;
  room: MessageMenuRoom | null;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const visible = open && !!room?.usable;
  useLayoutEffect(() => {
    if (open && !visible) { dismiss(); return; }
    if (!visible || !menu.current) return;
    return bindMessageMenuTabDismiss(menu.current, dismiss);
  }, [open, visible, dismiss]);
  useLayoutEffect(() => {
    if (visible) reposition?.();
  }, [visible, room, reposition]);
  // Motion's child can retain explicit visibility:visible and opacity:0
  // after the positioning wrapper becomes hidden. A closed menu must
  // disappear from layout, hit testing, keyboard and accessibility even
  // if that animation never finishes. Keep the component mounted so
  // Chakra's normal focus restoration and pending copy state survive.
  return <MenuList {...props} ref={menu}
    style={visible ? props.style : { ...props.style, display: "none" }}
    aria-hidden={visible ? props["aria-hidden"] : true} />;
}

// A real menu registers each emoji with Chakra's arrow-key navigation.
function EmojiInput({ onPick, onBegin, onDismiss, disabled }: {
  onPick: (emoji: string) => void;
  onBegin: () => void;
  onDismiss: () => void;
  disabled: boolean;
}) {
  const { isOpen, onOpen, onClose } = useDisclosure();
  return (
    <Menu
      isLazy
      placement="top-start"
      isOpen={isOpen}
      onOpen={() => { onBegin(); onOpen(); }}
      onClose={() => { onDismiss(); onClose(); }}
    >
      <MenuButton
        as={IconButton}
        aria-label="Insert emoji"
        isDisabled={disabled}
        icon={<Icon as={LuSmilePlus} />}
        size="sm"
        variant="ghost"
        color="ink.subtle"
        alignSelf="flex-end"
        mb="3px"
        _hover={{ color: "ink.base", bg: "surface.hover" }}
      />
      {/* Like message actions, this controlled picker must leave layout and
          accessibility when closed even if Motion retains a visible empty list. */}
      <MenuList minW="auto" p={1.5}
        style={isOpen ? undefined : { display: "none" }}
        aria-hidden={isOpen ? undefined : true}>
        <Box role="presentation" display="grid" gridTemplateColumns="repeat(6, 1fr)" gap={0.5}>
          {INPUT_EMOJI.map(([emoji, name]) => (
            <MenuItem
              type="button"
              key={emoji}
              aria-label={name}
              title={name}
              px={1.5}
              py={1}
              fontSize="lg"
              lineHeight={1}
              borderRadius="md"
              justifyContent="center"
              _hover={{ bg: "surface.hover" }}
              onClick={() => onPick(emoji)}
            >
              {emoji}
            </MenuItem>
          ))}
        </Box>
      </MenuList>
    </Menu>
  );
}

// WhatsApp-style animated "typing…" bubble with three bouncing dots.
function TypingBubble({ names }: { names: string[] }) {
  return (
    <Flex align="flex-end" gap={2} mt={2} animation={`${msgIn} 0.15s ease`}>
      <Box
        bg="chat.incoming"
        border="1px solid"
        borderColor="chat.incomingBorder"
        borderRadius="14px"
        borderTopLeftRadius="4px"
        boxShadow="0 1px 1px rgba(0,0,0,0.14)"
        display="flex"
        alignItems="center"
        gap={1}
        px={3.5}
        py={3}
      >
        {[0, 1, 2].map((i) => (
          <Box
            key={i}
            boxSize="6px"
            borderRadius="full"
            bg="chat.incomingMeta"
            animation={`${typingDot} 1.1s ease ${i * 0.15}s infinite`}
          />
        ))}
      </Box>
      {names.length > 0 && (
        <Text fontSize="xs" color="ink.subtle" maxW="240px" isTruncated>
          {names.join(", ")} {names.length === 1 ? "is" : "are"} typing…
        </Text>
      )}
    </Flex>
  );
}

function timeOf(unix: number) {
  return new Date(unix * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function sameDay(a: number, b: number) {
  return (
    new Date(a * 1000).toDateString() === new Date(b * 1000).toDateString()
  );
}

// "Today" / "Yesterday" / "12 March 2025" for the centered date dividers.
function dayLabel(unix: number) {
  const d = new Date(unix * 1000);
  const today = new Date();
  const yst = new Date();
  yst.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yst.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

// Only replace state when the thread actually changed — avoids the 2.5s poll
// re-rendering (and flickering) an unchanged list. Compares EVERY message's
// id, body, edited flag and reactions (not just the first/last) so an in-place
// edit or reaction landing anywhere in the thread shows up without a reload —
// the old first/last check silently dropped edits to middle messages.
function sameThread(a: readonly ChatMessage[], b: readonly ChatMessage[]) {
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.body !== y.body ||
      x.author !== y.author || x.email !== y.email || x.created_at !== y.created_at ||
      replyParentId(x) !== replyParentId(y) ||
      x.edited_at !== y.edited_at ||
      !sameReactionSnapshot(x, y) ||
      JSON.stringify(x.poll ?? null) !== JSON.stringify(y.poll ?? null)
    )
      return false;
  }
  return true;
}

const mdSx = {
  "& > *:first-of-type": { mt: 0 },
  "& > *:last-child": { mb: 0 },
  "& p": { lineHeight: 1.5, mb: 1.5 },
  "& a": { textDecoration: "underline" },
  "& code": {
    fontFamily: "mono",
    fontSize: "0.85em",
    bg: "blackAlpha.200",
    px: 1,
    py: 0.5,
    borderRadius: "sm",
  },
  "& pre": {
    bg: "blackAlpha.300",
    p: 2.5,
    borderRadius: "md",
    overflowX: "auto",
    my: 1.5,
  },
  "& pre code": { bg: "transparent", p: 0 },
  "& ul, & ol": { pl: 5, mb: 1.5 },
  "& li": { mb: 0.5 },
  "& blockquote": {
    bg: "blackAlpha.200",
    borderRadius: "sm",
    px: 2,
    py: 1,
    my: 1.5,
    opacity: 0.9,
  },
  "& h1, & h2, & h3": { fontWeight: 700, mt: 2, mb: 1, lineHeight: 1.3 },
  "& table": { borderCollapse: "collapse", my: 1.5, fontSize: "sm" },
  "& th, & td": {
    border: "1px solid",
    borderColor: "whiteAlpha.300",
    px: 2,
    py: 1,
  },
  "& img": { maxW: "260px", maxH: "260px", borderRadius: "md", mt: 1 },
};

// Voice-note links (uploaded as .webm/.ogg/.mp3) render as an inline player
// instead of a plain link; everything else stays a normal link.
// Pull the canonical target from a staged Markdown attachment preview.
function urlOf(md: string) {
  return singleChatAttachment(md)?.url ?? "";
}

const markdownComponents: Components = {
  a: ({ href, children, node }) => {
    if (node?.properties.dataCortexReference && href) {
      const context = githubReferenceContext(href);
      if (context) {
        return (
          <GithubReferenceLink context={context}>
            {children}
          </GithubReferenceLink>
        );
      }
    }
    // A repository named like an audio file is still a click-only reference.
    if (!node?.properties.dataCortexReference && href && AUDIO_RE.test(href)) {
      return (
        <Box
          as="audio"
          data-chat-file-locator={isChatAttachmentLocator(href) ? href : undefined}
          data-chat-file-kind="voice"
          controls
          preload="metadata"
          src={href}
          maxW="230px"
          my={1}
          borderRadius="10px"
        />
      );
    }
    // Chat attachments embedded mid-message download as files; a plain link
    // would just render the bytes in a new tab.
    if (isChatAttachmentLocator(href)) {
      return (
        <Box
          as="button"
          data-chat-file-locator={href}
          data-chat-file-kind="file"
          cursor="pointer"
          onClick={() => {
            void api.downloadChatAttachment(
              href,
              href.split("/").pop() || "file",
            );
          }}
        >
          {children}
        </Box>
      );
    }
    return (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    );
  },
  // Images inside mixed text+image messages get the same graceful loading and
  // broken-image fallback as full-bleed image cards.
  img: ({ src, alt }) => (
    <MediaImage src={src ?? ""} name={alt ?? "Image"} compact />
  ),
};
// Decorative waveform bars for the voice-note player; they pulse while playing.
function WaveBars({ playing, mine }: { playing: boolean; mine: boolean }) {
  const bars = [8, 14, 10, 18, 12, 16, 9, 15, 11, 17, 13, 7];
  return (
    <HStack spacing="2.5px" align="center" h="18px" aria-hidden>
      {bars.map((h, i) => (
        <Box
          key={i}
          w="2.5px"
          h={`${h}px`}
          borderRadius="full"
          bg={mine ? "whiteAlpha.800" : "ink.muted"}
          transformOrigin="center"
          sx={
            playing
              ? {
                  animation: `${waveKey} 0.9s ease-in-out ${i * 0.08}s infinite`,
                }
              : undefined
          }
        />
      ))}
    </HStack>
  );
}

// Compact voice-note player: play/pause + animated bars + duration. This
// replaces the raw <audio controls> element, which rendered as a second
// "card" inside the bubble.
function AudioBubble({ src, mine }: { src: string; mine: boolean }) {
  const ref = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [dur, setDur] = useState(0);
  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    const onMeta = () => setDur(a.duration || 0);
    a.addEventListener("loadedmetadata", onMeta);
    return () => a.removeEventListener("loadedmetadata", onMeta);
  }, [src]);
  const fmt = (s: number) => {
    if (!s || !isFinite(s)) return "";
    const m = Math.floor(s / 60);
    return `${m}:${String(Math.round(s % 60)).padStart(2, "0")}`;
  };
  const toggle = () => {
    const a = ref.current;
    if (!a) return;
    if (playing) a.pause();
    else void a.play().catch(() => undefined);
  };
  return (
    <Flex align="center" gap={2} py={1}>
      <audio
        ref={ref}
        src={src}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
      />
      <IconButton
        aria-label={playing ? "Pause voice note" : "Play voice note"}
        icon={<Icon as={playing ? LuPause : LuPlay} />}
        size="sm"
        borderRadius="full"
        variant="solid"
        bg={mine ? "whiteAlpha.250" : "blackAlpha.200"}
        color={mine ? "white" : "ink.base"}
        _hover={{ bg: mine ? "whiteAlpha.350" : "blackAlpha.300" }}
        onClick={toggle}
        flexShrink={0}
      />
      <WaveBars playing={playing} mine={mine} />
      <Text
        fontSize="xs"
        fontWeight={600}
        color={mine ? "whiteAlpha.800" : "ink.subtle"}
        sx={{ fontVariantNumeric: "tabular-nums" }}
        flexShrink={0}
      >
        {dur ? fmt(dur) : "Voice note"}
      </Text>
    </Flex>
  );
}

// Message image with graceful loading and error states: while it loads there's
// a soft placeholder with a spinner; if it can't load (broken or expired URL)
// it falls back to a tidy "preview unavailable" card instead of the browser's
// broken-image icon. Images keep their natural aspect ratio, capped to a max
// size, and never collapse to a sliver while loading.
function MediaImage({
  src,
  name,
  compact,
  onPreview,
  previewBlocked,
}: {
  src: string;
  name: string;
  compact?: boolean;
  onPreview?: (opener: HTMLButtonElement, image: HTMLImageElement) => void;
  previewBlocked?: boolean;
}) {
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const marker = compact && isChatAttachmentLocator(src) ? {
    "data-chat-file-locator": src, "data-chat-file-kind": "image", "data-chat-file-name": name,
  } : {};
  if (state === "error") {
    return (
      <Flex {...marker}
        direction="column"
        align="center"
        justify="center"
        gap={1.5}
        w={compact ? "180px" : "220px"}
        h={compact ? "120px" : "150px"}
        bg="blackAlpha.300"
        color="ink.muted"
      >
        <Icon as={LuImage} boxSize={compact ? "20px" : "24px"} />
        <Text fontSize="xs" fontWeight={600} maxW="170px" isTruncated>
          {name}
        </Text>
        <Text fontSize="xs" color="ink.subtle">
          Preview unavailable
        </Text>
      </Flex>
    );
  }
  const frame = <>
      <Box
        as="img"
        src={src}
        alt={name}
        loading="lazy"
        display="block"
        minW={compact ? "150px" : "170px"}
        minH={compact ? "90px" : "120px"}
        maxW={compact ? "240px" : "280px"}
        maxH={compact ? "240px" : "320px"}
        w="auto"
        h="auto"
        objectFit="cover"
        bg="blackAlpha.200"
        borderRadius={compact ? "10px" : undefined}
        opacity={state === "ok" ? 1 : 0}
        transition="opacity 0.2s"
        onLoad={() => setState("ok")}
        onError={() => setState("error")}
      />
      {state === "loading" && (
        <Center position="absolute" inset={0}>
          <Spinner size="sm" color="ink.muted" />
        </Center>
      )}
    </>;
  return <Box position="relative" {...marker}>
    {frame}
    {/* A sibling hit target keeps the original inline image exposed to
        accessibility APIs and mounted while the preview is open. */}
    {onPreview && state === "ok" && (
      <Box as="button" type="button" position="absolute" inset={0} w="full" h="full"
        bg="transparent" border={0} p={0} borderRadius="12px" cursor="pointer"
        _focusVisible={{ outline:"2px solid", outlineColor:"brand.400", outlineOffset:"-2px" }}
        aria-label={`Preview image ${name}`} title="Open image preview"
        disabled={previewBlocked}
        onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
          const image = event.currentTarget.parentElement?.querySelector("img");
          if (!previewBlocked && image) onPreview(event.currentTarget, image);
        }}>
        <Center aria-hidden="true" position="absolute" bottom="6px" right="6px" boxSize="24px"
          borderRadius="sm" bg="blackAlpha.700" color="white">
          <Icon as={VscOpenPreview} boxSize="15px" />
        </Center>
      </Box>
    )}
  </Box>;
}

type OpenChatImagePreview = {
  reference: ChatImageReference;
  source: HTMLImageElement;
  opener: HTMLButtonElement;
  timeline: HTMLDivElement;
  scope: ChatHistoryScope;
};

type Props = {
  draftBank?: ChatDraftBank;
  me: Me;
  orgId: number;
  viewerScope: string;
  onSeen: (id: number) => void;
  openingBoundary?: OpeningReadBoundary | null;
  groupId: number | null;
  groupScope?: api.Group["scope"];
  members: Member[];
  isAdmin: boolean;
  target: ChatTarget;
  // The active group's name (and member count) so the header shows the actual
  // conversation instead of a generic "Group".
  groupName?: string;
  groupMemberCount?: number;
  // Whether the user may clear the group chat (admin/root or group owner).
  canClearGroup?: boolean;
  // Chat appearance prefs, owned by the parent so the sidebar picker and the
  // chat pane stay in sync (wallpaper / font size / enter-to-send).
  prefs: ChatPrefs;
  onPrefsChange: (p: ChatPrefs) => void;
  alertMode?: { mode: ConversationAlertMode; setMode: (mode: ConversationAlertMode) => void };
};

function CopyMenuItem({ text }: { text: string }) {
  const toast = useToast();
  const [action] = useState(createChatCopyAction);
  const [phase, setPhase] = useState<ChatCopyPhase | "idle">("idle");
  const reset = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    setPhase("idle");
    return () => {
      action.invalidate();
      window.clearTimeout(reset.current);
    };
  }, [action, text]);

  return (
    <MenuItem
      aria-label="Copy message"
      aria-busy={phase === "pending"}
      isDisabled={phase === "pending"}
      type="button"
      icon={<Icon as={phase === "copied" ? VscCheck : LuCopy} />}
      borderRadius="md"
      onClick={() => {
        void action.copy(text, () => navigator.clipboard, next => {
          window.clearTimeout(reset.current);
          setPhase(next);
          if (next === "pending") return;
          toast(next === "copied" ? { title: "Message copied", status: "success", duration: 1500 }
            : { title: "Could not copy message", description: "Select the text and copy it manually.", status: "error", duration: 3500 });
          reset.current = window.setTimeout(() => setPhase("idle"), 1200);
        });
      }}
    >
      {phase === "copied" ? "Copied" : phase === "pending" ? "Copying…" : "Copy message"}
    </MenuItem>
  );
}

function ChatView(props: Props) {
  // A session owns all transient composer, dialog, message, and media state.
  // React must replace that session *before* painting another conversation,
  // including a different org/viewer. A passive effect that resets draft and
  // messages after rendering cannot isolate an old attachment or edit.
  const key = JSON.stringify([chatSessionKey(props.viewerScope, props.orgId, props.groupId, props.target), props.me.email, props.me.role]);
  return <ChatAccessBoundary key={key} {...props} />;
}

function ChatAccessBoundary(props: Props) {
  const [denied, setDenied] = useState(false);
  const onDenied = useCallback(() => { props.draftBank?.purge(); setDenied(true); }, [props.draftBank]);
  if (denied) return (
    <Center flex={1} flexDirection="column" gap={2}>
      <Text role="status">This conversation is unavailable.</Text>
      <Button size="sm" variant="ghost" onClick={() => setDenied(false)}>Try again</Button>
    </Center>
  );
  return <ChatSession {...props} onDenied={onDenied} />;
}

function ChatSession({
  me,
  draftBank,
  orgId,
  viewerScope,
  onSeen,
  openingBoundary,
  onDenied,
  groupId,
  groupScope,
  members,
  isAdmin,
  target,
  groupName,
  groupMemberCount,
  canClearGroup,
  prefs,
  onPrefsChange: setPrefs,
  alertMode,
}: Props & { onDenied: () => void }) {
  const toast = useToast();
  const fontSize = FONT_SIZES[prefs.fontSize];
  const wallDef = WALLPAPERS[prefs.wallpaper] ?? WALLPAPERS.none;
  const wall = wallDef;
  const [liveMessages, setLiveMessages] = useState<ChatMessage[]>([]);
  const openingCaptured = useRef(false);
  const openingBoundaryRef = useRef(openingBoundary);
  openingBoundaryRef.current = openingBoundary;
  const openingAnchorRef = useRef<number | null>(null);
  const [openingAnchor, setOpeningAnchor] = useState<number | null>(null);
  function updateOpeningAnchor(id: number | null) {
    openingAnchorRef.current = id;
    setOpeningAnchor(id);
  }
  const [searchOpen, setSearchOpen] = useState(false);
  const [originalReply, setOriginalReply] = useState<ReplyOriginalReference | null>(null);
  const [imagePreview, setImagePreview] = useState<OpenChatImagePreview | null>(null);
  const imagePreviewRef = useRef<OpenChatImagePreview | null>(null);
  const imagePreviewOpen = imagePreview != null;
  const [directTransferOpen, setDirectTransferOpen] = useState(false);
  const directTransferVisible = useRef(false);
  const onDirectTransferOpen = useCallback((open: boolean) => {
    directTransferVisible.current = open;
    setDirectTransferOpen(open);
  }, []);
  const [messageDelivery] = useState(createMessageDeliveryGuard);
  // Edit-specific 403/404 may mean a missing/refused message, not loss of
  // access to the entire conversation. A scoped read resolves that boundary.
  const [editDelivery] = useState(() => createMessageDeliveryGuard([400, 401, 413]));
  const [messageNotice, setMessageNotice] = useState<"unconfirmed" | "refused" | "checking" | "failed" | "review" | null>(null);
  const messageLocked = messageNotice != null && messageNotice !== "review";
  const [replyId, setReplyId] = useState<number | null>(null);
  const [replyUncertain, setReplyUncertain] = useState(false);
  const refreshingReplyRef = useRef(false);
  const [refreshingReply, setRefreshingReply] = useState(false);
  const [replyFeedback, setReplyFeedback] = useState("");
  const [authorized, setAuthorized] = useState(false);
  const [reactionVisible, setReactionVisible] = useState(() => !document.hidden);
  const [reactionWrites] = useState(createReactionMutationGuard);
  const [reactionMutations, setReactionMutations] = useState(() => reactionWrites.snapshot());
  const [reactionNotice, setReactionNotice] = useState<"fresh" | "failed" | null>(null);
  const reactionReviewNeeded = Object.values(reactionMutations).some(m => m.review);
  const reactionReviewing = Object.values(reactionMutations).some(m => m.review && m.pending);
  const [draft, setDraft] = useState("");
  const draftValue = useRef("");
  const draftLease = useRef<ChatDraftLease | null>(null);
  const draftAdmitted = useRef(false);
  const draftMode = useRef<"message" | "reply" | "edit">("message");
  const [draftRetention, setDraftRetention] = useState<DraftRetention | "submitted">("empty");

  function assignDraft(value: string, retain = true) {
    draftValue.current = value;
    setDraft(value);
    if (retain && draftMode.current === "message" && draftBank) {
      setDraftRetention(draftLease.current?.save(value) ?? "inactive");
    }
  }

  function clearRetainedDraft() {
    draftLease.current?.clear();
    setDraftRetention("empty");
  }

  function restoreOrdinaryDraft() {
    draftMode.current = "message";
    const saved = draftLease.current?.read() ?? "";
    assignDraft(saved, false);
    setDraftRetention(saved ? "saved" : "empty");
  }

  const [sending, setSending] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearDelivery] = useState(createConversationClearGuard);
  const [clearNotice, setClearNotice] = useState<"pending" | "unconfirmed" | "checking" | "failed" | "review" |
    "checking-permission" | "permission-unknown" | "refused" | null>(null);
  const clearLocked = clearNotice != null && clearNotice !== "review" && clearNotice !== "refused";
  const [confirmDel, setConfirmDel] = useState<number | null>(null);
  const [deleteDelivery] = useState(() => createMessageDeliveryGuard([400, 401, 413]));
  const [deleteNotice, setDeleteNotice] = useState<"pending" | "unconfirmed" | "refused" | "checking" | "failed" | "review" | null>(null);
  const deleteLocked = deleteNotice != null && deleteNotice !== "review";
  const [editing, setEditing] = useState<number | null>(null);
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionMenuId = useId();
  const pendingCaret = useRef<{ value: string; caret: number; focus?: HTMLTextAreaElement } | null>(null);
  const emojiSelection = useRef<{
    element: HTMLTextAreaElement; value: string; start: number; end: number;
    mode: "message" | "reply" | "edit"; replyId: number | null; editing: number | null;
  } | null>(null);
  const [typing, setTyping] = useState<number[]>([]);
  const [presence, setPresence] = useState<Record<number, Presence>>({});
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Measure the existing message scroller once per conversation. A body
  // portal otherwise uses the viewport boundary and can cover the composer
  // even when Popper considers the menu fully visible.
  const [messageMenuBounds, setMessageMenuBounds] = useState<{
    boundary: HTMLDivElement; room: MessageMenuRoom;
  } | null>(null);
  const [activeMessageMenu,setActiveMessageMenu]=useState<ActiveMessageMenuLayout|null>(null);
  const activeMessageMenuRef=useRef<ActiveMessageMenuLayout|null>(null);
  const clearMessageMenu=useCallback((messageId:number)=>{
    if(activeMessageMenuRef.current?.messageId!==messageId)return;
    activeMessageMenuRef.current=null;setActiveMessageMenu(null);
  },[]);
  const refreshMessageMenu=useCallback(()=>{
    const previous=activeMessageMenuRef.current;
    if(!previous)return;
    const next=measureActiveMessageMenu(previous.messageId,previous.trigger,previous.boundary);
    if(!next){clearMessageMenu(previous.messageId);return;}
    if(sameMessageMenuLayout(previous,next))return;
    activeMessageMenuRef.current=next;setActiveMessageMenu(next);
  },[clearMessageMenu]);
  function prepareMessageMenu(messageId:number,trigger:HTMLElement) {
    const boundary=scrollRef.current;
    const next=boundary&&measureActiveMessageMenu(messageId,trigger,boundary);
    if(!next?.room.usable)return false;
    activeMessageMenuRef.current=next;setActiveMessageMenu(next);return true;
  }
  useLayoutEffect(() => {
    const boundary = scrollRef.current;
    if (!boundary) return;
    const pointer = window.matchMedia("(hover: none), (any-pointer: coarse)");
    const measure = () => {
      const pane=messageMenuPane(boundary),viewport=messageMenuViewport();
      const room = measureMessageMenuRoom(
        Math.max(0,Math.min(pane.right,viewport.right)-Math.max(pane.left,viewport.left)),
        Math.max(0,Math.min(pane.bottom,viewport.bottom)-Math.max(pane.top,viewport.top)),
        pointer.matches,
      );
      setMessageMenuBounds(previous => previous?.boundary === boundary &&
        previous.room.width === room.width && previous.room.height === room.height &&
        previous.room.usable === room.usable ? previous : { boundary, room });
      refreshMessageMenu();
    };
    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(boundary);
    pointer.addEventListener("change", measure);
    window.addEventListener("resize", measure);
    boundary.addEventListener("scroll",refreshMessageMenu,{passive:true});
    const viewport=window.visualViewport;
    viewport?.addEventListener("resize",measure);
    viewport?.addEventListener("scroll",refreshMessageMenu);
    return () => {
      observer?.disconnect();
      pointer.removeEventListener("change", measure);
      window.removeEventListener("resize", measure);
      boundary.removeEventListener("scroll",refreshMessageMenu);
      viewport?.removeEventListener("resize",measure);
      viewport?.removeEventListener("scroll",refreshMessageMenu);
    };
  }, [refreshMessageMenu]);
  // Observe only the currently open anchor/row and relevant conversation DOM
  // changes, not a separate observer per message or a continuous frame loop.
  const menuTrigger=activeMessageMenu?.trigger;
  const menuTimeline=activeMessageMenu?.boundary;
  useLayoutEffect(()=>{
    if(!menuTrigger||!menuTimeline)return;
    const row=menuTrigger.closest("[data-chat-row]");
    const observer=typeof ResizeObserver==="function"?new ResizeObserver(refreshMessageMenu):null;
    observer?.observe(menuTrigger);
    if(row)observer?.observe(row);
    const changes=typeof MutationObserver==="function"?new MutationObserver(refreshMessageMenu):null;
    changes?.observe(menuTimeline,{childList:true,subtree:true,characterData:true});
    return ()=>{observer?.disconnect();changes?.disconnect();};
  },[menuTrigger,menuTimeline,refreshMessageMenu]);
  const messageMenuBoundary = messageMenuBounds?.boundary;
  const messageMenuRoom = messageMenuBounds?.room ?? null;
  const menuUsable = !!messageMenuRoom?.usable;
  const messageMenuModifiers = useMemo<MenuProps["modifiers"]>(() => messageMenuBoundary ? [
    // The side-specific height already fits above or below the trigger.
    // Keep Popper's horizontal clamping, but never vertically shift through
    // the anchor or flip to the side for which this height was not measured.
    { name: "preventOverflow", options: {
      boundary: messageMenuBoundary, padding: MESSAGE_MENU_INSET, altAxis: false, tether: false,
    } },
  ] : undefined, [messageMenuBoundary]);
  const explainMenuSpace = () => toast({
    title: "Expand the conversation to open message actions.",
    description: "Dismiss the keyboard or make the chat pane larger.",
    status: "info", duration: 3000,
  });
  // Floating “jump to latest” pill: appears when you've scrolled away from the
  // bottom so a long thread never leaves you stranded.
  const [showJump, setShowJump] = useState(false);
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setShowJump(el.scrollHeight - el.scrollTop - el.clientHeight > 240);
  }, []);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const prevNewest = useRef<number | null>(null);
  const lastTypingPing = useRef(0);
  const attachInput = useRef<HTMLInputElement>(null);
  const active = useRef(false);
  const readFence = useRef(createChatReadFence());
  const sendingRef = useRef(false);
  const [attachmentBatch] = useState(createChatAttachmentBatch);
  const [uploadStep, setUploadStep] = useState<{ index: number; total: number } | null>(null);
  const [uploadNotice, setUploadNotice] = useState("");
  const stopAttachments = useCallback(() => {
    if (attachmentBatch.cancel() && active.current) {
      setUploadStep(null);
      setUploadNotice("Upload stopped. Only the attachments shown below will be sent.");
    }
  }, [attachmentBatch]);
  const voice = useRef<ReturnType<typeof createVoiceNoteCapture> | null>(null);
  const voiceUpload = useRef<AbortController | null>(null);
  const [voicePhase, setVoicePhase] = useState<"idle" | "asking" | "recording" | "staging">("idle");
  const recording = voicePhase !== "idle";
  const [recSeconds, setRecSeconds] = useState(0);
  // Attachments staged in the composer (uploaded, waiting to be sent). They
  // show as chips above the input and become part of the message on send.
  const [pends, setPends] = useState<
    { kind: "image" | "file" | "voice"; name: string; markdown: string }[]
  >([]);

  const composerBudgetId = useId();
  const composerBudgetErrorId = useId();
  const composerBudget = useMemo(
    () => composeChatBody(draft, pends.map(p => p.markdown)),
    [draft, pends],
  );
  const replyWireInvalid = composerBudget.status === "ready" && replyId != null &&
    !replyBodyFitsWire(target.kind, orgId, replyId, composerBudget.text);
  const composerBudgetError = composerBudget.status === "invalid"
    ? "The message contains invalid Unicode text. Remove or replace the invalid text."
    : composerBudget.status === "too-large"
      ? "Shorten the message or remove an attachment reference before sending."
      : replyWireInvalid
        ? "This reply is too large after JSON escaping. Shorten it before sending."
        : "";

  // End the session synchronously at the commit boundary. Already-started
  // server writes may finish in their original conversation, but none of
  // their continuations may mutate another session or start another upload.
  useLayoutEffect(() => {
    active.current = true;
    const abandon = () => {
      setReactionVisible(!document.hidden);
      if (document.hidden) stopAttachments();
    };
    const unbindVoiceExit = bindVoiceNoteExit(document, window, abandonRecording);
    document.addEventListener("visibilitychange", abandon);
    window.addEventListener("pagehide", stopAttachments);
    return () => {
      active.current = false;
      draftLease.current?.close();
      draftLease.current = null;
      draftAdmitted.current = false;
      readFence.current.invalidate();
      unbindVoiceExit();
      document.removeEventListener("visibilitychange", abandon);
      window.removeEventListener("pagehide", stopAttachments);
      attachmentBatch.cancel();
      const capture = voice.current;
      voice.current = null;
      capture?.discard();
      voiceUpload.current?.abort();
      voiceUpload.current = null;
    };
  }, [attachmentBatch, stopAttachments]);

  const peer =
    target.kind === "dm"
      ? members.find((m) => m.id === target.userId)
      : undefined;
  const canSend = authorized && (target.kind === "group" ? groupId != null : !!peer);
  useLayoutEffect(() => { if (!canSend) stopAttachments(); }, [canSend, stopAttachments]);
  const directTransferScope = resolveDirectDmPanelScope(orgId, viewerScope, me, members, target);
  // Attachments are stored against the conversation they are pasted into, and
  // only read back there.
  const convo: api.ChatConversation =
    target.kind === "dm"
      ? { dmWith: target.userId }
      : { groupId: groupId ?? undefined };

  const targetKind = target.kind;
  const dmId = target.kind === "dm" ? target.userId : null;
  const chatGroupId = target.kind === "group" ? groupId : null;
  const anchor = useRef<{ row: HTMLElement; top: number } | null>(null);
  const rememberAnchor = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const top = scroller.getBoundingClientRect().top;
    const row = Array.from(scroller.querySelectorAll<HTMLElement>("[data-chat-row]"))
      .find(el => el.getBoundingClientRect().bottom > top);
    anchor.current = row ? { row, top: row.getBoundingClientRect().top } : null;
  }, []);
  const { tools, history, search, searchContext } = useConversationTools(
    viewerScope, orgId, targetKind, chatGroupId ?? dmId, active, onDenied, rememberAnchor,
  );
  const reactionLifetime = tools.current?.scope;
  const messages = useMemo(() => [...(history?.older ?? []), ...liveMessages], [history?.older, liveMessages]);
  const timelineIds = useMemo(() => new Set(messages.map(m => m.id)), [messages]);
  const openingAnchorVisible = openingAnchor != null && timelineIds.has(openingAnchor) &&
    history?.change !== "reset" && !history?.windowReset;
  useLayoutEffect(() => {
    if (openingAnchor != null && !openingAnchorVisible) updateOpeningAnchor(null);
  }, [openingAnchor, openingAnchorVisible]);
  // A reply's parent metadata is admitted only while that same reply is in
  // the current scoped timeline. Do not keep a captured ID after removal.
  const currentReplyRows = useRef(messages);
  currentReplyRows.current = messages;
  const originalAdmitted = useCallback((reference: ReplyOriginalReference) =>
    currentReplyRows.current.some(row => row.id === reference.replyId && replyParentId(row) === reference.parentId), []);
  const showOriginalDialog = !!originalReply && !!reactionLifetime && canSend && originalAdmitted(originalReply);
  useLayoutEffect(() => {
    if (originalReply && !showOriginalDialog) {
      setOriginalReply(null);
      setSearchOpen(false);
    }
  }, [originalReply, showOriginalDialog]);
  const actorId = members.find(m => m.email === me.email)?.id;
  const pinScope = targetKind === "group" && chatGroupId != null &&
    (groupScope === "group" || groupScope === "org") && (me.role === "root" || actorId != null)
      ? { groupId: chatGroupId, orgId, groupScope, actorEmail: me.email,
          actorRole: me.role, actorId: me.role === "root" ? null : actorId! }
      : null;
  const pins = useGroupPins(pinScope, canSend, timelineIds, onDenied, () => {
    stopAttachments();
    if (voice.current) abandonRecording();
    tools.current?.search.clear();
    setOriginalReply(null);
    setSearchOpen(false);
  });
  const imagePreviewBlocked = !canSend || !reactionVisible || searchOpen || directTransferOpen ||
    pins.state.open || attachmentBatch.busy || recording || sending || confirmClear || confirmDel != null;

  function imagePreviewSourceCurrent(selection: OpenChatImagePreview) {
    if (!active.current || document.hidden || scrollRef.current !== selection.timeline ||
        tools.current?.scope !== selection.scope || !selection.scope.isCurrent()) return false;
    const { reference, source, opener, timeline } = selection;
    const now = currentSingleImage(currentReplyRows.current, reference.message, reference.locator);
    if (!now || now.name !== reference.name) return false;
    const row = loadedChatFileRow(timeline, reference);
    return !!row?.contains(opener) && row.contains(source) && source.isConnected &&
      source.parentElement === opener.parentElement &&
      loadedPreviewImage(source, reference.locator, window.location.origin);
  }

  function openImagePreview(message: number, locator: string, opener: HTMLButtonElement, source: HTMLImageElement) {
    const timeline = scrollRef.current, scope = tools.current?.scope;
    if (imagePreviewBlocked || imagePreviewRef.current || !timeline || !scope ||
        directTransferVisible.current || sendingRef.current || attachmentBatch.busy || voice.current) return;
    const reference = currentSingleImage(currentReplyRows.current, message, locator);
    if (!reference) return;
    const selection = { reference, opener, source, timeline, scope };
    if (!imagePreviewSourceCurrent(selection)) return;
    imagePreviewRef.current = selection;
    setImagePreview(selection);
  }

  function closeImagePreview(restoreFocus = false) {
    const selection = imagePreviewRef.current;
    imagePreviewRef.current = null;
    setImagePreview(null);
    if (!restoreFocus || !selection) return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!imagePreviewRef.current && imagePreviewSourceCurrent(selection) &&
          !selection.opener.disabled && !selection.opener.closest('[inert],[aria-hidden="true"]')) {
        selection.opener.focus({ preventScroll: true });
      }
    }));
  }

  // Fence the canvas immediately on a replaced/deleted row, access loss,
  // hidden tab or another conversation surface taking over. The existing
  // ChatSession lifetime still disposes everything on a conversation switch.
  const imagePreviewAdmitted = imagePreview != null && !imagePreviewBlocked &&
    currentSingleImage(messages, imagePreview.reference.message, imagePreview.reference.locator)?.name === imagePreview.reference.name;
  useLayoutEffect(() => {
    if (imagePreview && (!imagePreviewAdmitted || !imagePreviewSourceCurrent(imagePreview))) closeImagePreview();
  }, [imagePreview, imagePreviewAdmitted, messages]);

  useLayoutEffect(() => {
    const saved = anchor.current;
    anchor.current = null;
    if (saved && scrollRef.current?.contains(saved.row)) {
      scrollRef.current.scrollTop += saved.row.getBoundingClientRect().top - saved.top;
    }
  }, [history]);
  const load = useCallback(async (): Promise<boolean> => {
    if (!active.current) return false;
    const read = readFence.current.begin();
    try {
      const r =
        targetKind === "group"
          ? chatGroupId == null
            ? null
            : await api.getGroupChat(chatGroupId, true)
          : dmId == null
            ? null
            : await api.getDm(dmId, orgId, true);
      if (r && active.current && readFence.current.accept(read)) {
        const pager = tools.current?.history;
        if (!pager) return false;
        if (!draftAdmitted.current) {
          draftAdmitted.current = true;
          const currentScope = tools.current?.scope;
          const lease = currentScope && draftBank?.open(currentScope, () => {
            if (!active.current) return;
            // Use the existing authorization boundary to synchronously fence
            // every composer, reply, attachment and voice continuation.
            active.current = false;
            readFence.current.invalidate();
            onDenied();
          });
          if (lease) {
            draftLease.current = lease;
            const saved = lease.read();
            draftValue.current = saved;
            setDraft(saved);
            setDraftRetention(saved ? "saved" : "empty");
          }
        }
        const last = pager.current;
        if (last.status === "waiting-for-live" || !sameThread(last.live, r.messages))
          pager.replaceLive(r.messages);
        if (!openingCaptured.current) {
          // Capture once, before the accepted rows paint and the existing
          // visible-tail effect can advance their read marker.
          openingCaptured.current = true;
          updateOpeningAnchor(firstNewLoadedMessage(openingBoundaryRef.current, pager.current.live, me.email));
        } else if (openingAnchorRef.current != null) {
          // Only inspect the new projection while there is an anchor. Once it
          // leaves the loaded rows or that history resets it cannot revive.
          const current = pager.current;
          if (last.change === "reset" || current.change === "reset" || current.windowReset ||
              !current.messages.some(row => row.id === openingAnchorRef.current)) updateOpeningAnchor(null);
        }
        setAuthorized(true);
        setLiveMessages(prev => sameThread(prev, r.messages) ? prev : r.messages);
        const nextTyping = r.typing ?? [];
        setTyping(prev => prev.length === nextTyping.length && prev.every((id, i) => id === nextTyping[i]) ? prev : nextTyping);
        return true;
      }
    } catch (error) {
      if (active.current && chatAccessLost(error) && readFence.current.accept(read)) {
        // Invalidate every pending read and write continuation immediately. The
        // boundary unmounts all drafts, dialogs, messages and recorder state.
        active.current = false;
        readFence.current.invalidate();
        onDenied();
      }
      // A timeout/network failure is not evidence of an authorization change.
    }
    return false;
  }, [targetKind, chatGroupId, dmId, orgId, onDenied, tools, draftBank, me.email]);

  // Poll org presence (who's online / last seen) independently of the thread.
  useEffect(() => {
    let stop = false;
    const poll = async () => {
      try {
        const r = await api.getPresence(orgId);
        if (!stop && active.current)
          setPresence(Object.fromEntries(r.presence.map((p) => [p.id, p])));
      } catch {
        /* ignore */
      }
    };
    poll();
    const id = window.setInterval(poll, 15000);
    return () => {
      stop = true;
      window.clearInterval(id);
    };
  }, [orgId]);

  useEffect(() => {
    load();
    const id = window.setInterval(load, 2500);
    return () => {
      readFence.current.invalidate();
      window.clearInterval(id);
    };
  }, [load]);

  // Mark only the latest *rendered* live message. Tab focus returning may
  // reveal an unchanged snapshot, so don't depend on a future network change.
  const lastVisibleId = liveMessages[liveMessages.length - 1]?.id;
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!authorized || searchOpen || directTransferOpen || imagePreviewOpen || lastVisibleId == null || !scroller) return;
    const tail = scroller.querySelector<HTMLElement>(`[data-chat-row="${lastVisibleId}"]`);
    if (!tail) return;
    let marked = false;
    const seen = () => {
      if (marked || !active.current || directTransferVisible.current || imagePreviewRef.current || document.hidden || !document.hasFocus()) return;
      // A rendered but off-screen row (e.g. while reading history) is unread.
      const row = tail.getBoundingClientRect(), pane = scroller.getBoundingClientRect();
      if (row.height <= 0 || row.width <= 0 || row.bottom <= Math.max(pane.top, 0) ||
          row.top >= Math.min(pane.bottom, window.innerHeight) ||
          row.right <= Math.max(pane.left, 0) || row.left >= Math.min(pane.right, window.innerWidth)) return;
      marked = true;
      onSeen(lastVisibleId);
    };
    const observer = typeof IntersectionObserver === "function"
      ? new IntersectionObserver(seen, { root: scroller }) : null;
    observer?.observe(tail);
    if (!observer) scroller.addEventListener("scroll", seen, { passive: true });
    document.addEventListener("visibilitychange", seen);
    window.addEventListener("focus", seen);
    seen();
    return () => {
      observer?.disconnect();
      if (!observer) scroller.removeEventListener("scroll", seen);
      document.removeEventListener("visibilitychange", seen);
      window.removeEventListener("focus", seen);
    };
  }, [authorized, lastVisibleId, searchOpen, directTransferOpen, imagePreviewOpen, onSeen]);

  // Prepending old rows must not scroll to the bottom or mark them as read.
  useEffect(() => {
    if (lastVisibleId != null && lastVisibleId !== prevNewest.current && !showJump && !imagePreviewRef.current)
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    prevNewest.current = lastVisibleId ?? null;
  }, [lastVisibleId, showJump]);

  function cancelReply(retainText = false) {
    if (draftMode.current === "reply") {
      draftMode.current = "message";
      // Only the user's explicit Cancel converts reply text into a normal
      // retained draft. Automatic clear/edit transitions never do so.
      if (retainText) {
        if (draftBank) setDraftRetention(draftLease.current?.save(draftValue.current) ?? "inactive");
      } else {
        restoreOrdinaryDraft();
      }
    }
    tools.current?.reply.cancel();
    setReplyId(null);
    setReplyFeedback("");
  }

  function chooseReply(id: number) {
    const t = tools.current;
    if (attachmentBatch.busy || !t || !canSend || messageDelivery.phase !== "ready" || sendingRef.current || replyUncertain || editing != null) return;
    if (!t.reply.selectParent(id, { scope: t.scope, messages: t.history.current.messages })) return;
    draftMode.current = "reply";
    setDraftRetention("empty");
    setReplyId(id);
    setReplyFeedback("");
    // The menu restores its trigger on close. Focus the chosen composer
    // after that restoration, but never a conversation that has been left.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (active.current) inputRef.current?.focus();
    }));
  }

  async function refreshUncertainReply() {
    const t = tools.current;
    if (!t || sendingRef.current || refreshingReplyRef.current || !replyUncertain) return;
    refreshingReplyRef.current = true;
    setRefreshingReply(true);
    try {
      readFence.current.invalidate();
      if (!await load() || !active.current || tools.current !== t) return;
      t.reply.dispose();
      t.reply = createChatReplySender(t.scope);
      // Keep reply mode and draft. Sending again always needs another user action.
      setReplyUncertain(false);
      setReplyFeedback("Conversation refreshed. Check for your reply before sending again.");
    } finally {
      refreshingReplyRef.current = false;
      if (active.current) setRefreshingReply(false);
    }
  }

  async function refreshUnconfirmedMessage() {
    const origin = tools.current;
    const delivery = editing != null ? editDelivery : messageDelivery;
    if (!origin || !active.current || delivery.phase !== "unconfirmed") return;
    setMessageNotice("checking");
    const fresh = await delivery.refresh(async () => {
      readFence.current.invalidate();
      // A potentially saved edit can leave older pages with stale message text.
      // Do not make old rows disappear if the scoped review fails.
      return discardHistoryAfterFreshRead(
        load, () => active.current && tools.current === origin,
        () => { if (editing != null) invalidateExtras(); },
      );
    });
    if (active.current && tools.current === origin) setMessageNotice(fresh ? "review" : "failed");
  }

  function invalidateExtras() {
    const t = tools.current;
    t?.history.resetOlder();
    t?.search.clear();
  }

  async function send() {
    const budget = composeChatBody(draftValue.current, pends.map(p => p.markdown));
    if (budget.status !== "ready" ||
        (replyId != null && !replyBodyFitsWire(target.kind, orgId, replyId, budget.text))) return;
    const text = budget.text;
    if (attachmentBatch.busy || uploadStep || !active.current || directTransferVisible.current ||
        messageDelivery.phase !== "ready" || editDelivery.phase !== "ready" || sendingRef.current || refreshingReplyRef.current || !canSend || replyUncertain) return;
    sendingRef.current = true;
    // The dispatch is deliberate. Do this before awaiting I/O so a pane
    // change while acknowledgement is pending cannot restore a duplicate.
    if (draftMode.current !== "edit") draftLease.current?.clear();
    if (draftMode.current === "message") setDraftRetention("submitted");
    setSending(true);
    try {
      if (editing != null) {
        const origin = tools.current;
        if (!origin || !timelineIds.has(editing) || deleteDelivery.phase !== "ready" || clearDelivery.phase !== "ready") return;
        let refused = false;
        const result = await editDelivery.post(async () => {
          try {
            if (target.kind === "group") await api.editWorkspaceChat(editing, text, origin.scope.signal);
            else await api.editDm(editing, text, origin.scope.signal);
          } catch (e) {
            const status = e && typeof e === "object" && "status" in e ? e.status : null;
            refused = status === 403 || status === 404;
            throw e;
          }
        });
        if (!active.current || tools.current !== origin) return;
        if (result !== "sent") {
          if (result === "unconfirmed") {
            readFence.current.invalidate();
            setMessageNotice(refused ? "refused" : "unconfirmed");
          }
          return;
        }
      } else if (replyId != null) {
        const t = tools.current;
        if (!t) return;
        const source = { scope: t.scope, messages: t.history.current.messages };
        const parent = t.reply.selectParent(replyId, source);
        if (!parent) {
          setReplyFeedback("The parent is no longer available. Choose another message or cancel the reply.");
          return;
        }
        const result = await t.reply.send(parent, text, source);
        if (!active.current || tools.current !== t) return;
        if (result.state === "uncertain") {
          setReplyUncertain(true); setReplyFeedback(result.message); return;
        }
        if (result.state === "not-sent") {
          if (result.reason === "access-denied") { active.current = false; onDenied(); return; }
          setReplyFeedback(result.reason === "invalid" ? "Reply not sent. Shorten the message and try again." :
            "Reply not sent. Check the parent message before trying again.");
          return;
        }
        if (!result.isCurrent()) return;
        setReplyId(null); setReplyFeedback("");
      } else {
        const origin = tools.current;
        if (!origin) return;
        const post = target.kind === "dm" ? () => api.postDm(target.userId, text, orgId)
          : groupId != null ? () => api.postGroupChat(groupId, text) : null;
        if (!post) return;
        const result = await messageDelivery.post(post);
        if (!active.current || tools.current !== origin) return;
        if (result !== "sent") {
          if (result === "unconfirmed") setMessageNotice("unconfirmed");
          return;
        }
      }
      if (!active.current) return;
      setMessageNotice(null);
      setUploadNotice("");
      if (editing != null) invalidateExtras();
      else tools.current?.search.clear();
      setEditing(null);
      if (editing != null) restoreOrdinaryDraft();
      else {
        draftMode.current = "message";
        assignDraft("", false);
        clearRetainedDraft();
      }
      setPends([]);
      setMention(null);
      requestAnimationFrame(autoGrow);
      readFence.current.invalidate();
      await load();
    } catch (e) {
      if (!active.current) return;
      if (chatAccessLost(e)) { active.current = false; readFence.current.invalidate(); onDenied(); return; }
      toast({
        title: e instanceof Error ? e.message : "Couldn't send",
        status: "error",
        duration: 3000,
      });
    } finally {
      sendingRef.current = false;
      if (active.current) setSending(false);
    }
  }

  function startEdit(m: ChatMessage) {
    if (!active.current || !canSend || attachmentBatch.busy || sendingRef.current || m.poll || replyUncertain ||
        messageDelivery.phase !== "ready" || editDelivery.phase !== "ready" ||
        deleteDelivery.phase !== "ready" || clearDelivery.phase !== "ready") return;
    setMessageNotice(null);
    cancelReply();
    draftMode.current = "edit";
    setDraftRetention("empty");
    setEditing(m.id);
    assignDraft(m.body, false);
    setPends([]);
    setMention(null);
    // The menu restores its trigger on close. Focus the chosen composer
    // after that restoration, but never a conversation that has been left.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (active.current) inputRef.current?.focus();
    }));
  }

  function cancelEdit() {
    if (sendingRef.current || messageDelivery.phase !== "ready" || editDelivery.phase !== "ready") return;
    setEditing(null);
    setMessageNotice(null);
    restoreOrdinaryDraft();
    setPends([]);
  }

  async function doDelete(id: number) {
    if (!active.current || document.hidden || directTransferVisible.current || !canSend ||
        sendingRef.current || editing != null || messageDelivery.phase !== "ready" ||
        deleteDelivery.phase !== "ready" || clearDelivery.phase !== "ready" || !timelineIds.has(id)) return;
    const origin = tools.current;
    if (!origin) return;
    const current = () => active.current && tools.current === origin;
    let refused = false;
    const operation = deleteDelivery.post(async () => {
      try {
        if (target.kind === "group") await api.deleteWorkspaceChatMsg(id, origin.scope.signal);
        else await api.deleteDmMsg(id, origin.scope.signal);
      } catch (e) {
        const status = e && typeof e === "object" && "status" in e ? e.status : null;
        refused = status === 403 || status === 404;
        throw e;
      }
    });
    setDeleteNotice("pending");
    try {
      const result = await operation;
      if (!current() || result === "blocked") return;
      if (result === "unconfirmed") {
        // A missing receipt or refusal is not evidence the row is still
        // present; never remove it based on an arbitrary success body.
        readFence.current.invalidate();
        setDeleteNotice(refused ? "refused" : "unconfirmed");
        return;
      }
      setDeleteNotice(null);
      readFence.current.invalidate();
      origin.history.removeConfirmedMessage(id);
      origin.search.clear();
      setLiveMessages(prev => prev.filter(m => m.id !== id));
      void load();
    } catch (e) {
      if (!current()) return;
      if (e && typeof e === "object" && "status" in e && e.status === 401) {
        active.current = false;
        readFence.current.invalidate();
        onDenied();
        return;
      }
      setDeleteNotice(null);
      toast({title: "Couldn't delete message", status: "error", duration: 3000});
    }
  }

  async function reviewDeletion() {
    const origin = tools.current;
    if (!origin || !active.current || document.hidden || directTransferVisible.current ||
        deleteDelivery.phase !== "unconfirmed") return;
    setDeleteNotice("checking");
    const fresh = await deleteDelivery.refresh(() => {
      readFence.current.invalidate();
      return discardHistoryAfterFreshRead(
        load, () => active.current && tools.current === origin,
        invalidateExtras,
      );
    });
    if (active.current && tools.current === origin) setDeleteNotice(fresh ? "review" : "failed");
  }

  async function react(msgId: number, emoji: string) {
    if (!active.current || directTransferVisible.current || !canSend || document.hidden) return;
    const origin = tools.current;
    if (!origin) return;
    const attempt = reactionWrites.begin(msgId);
    if (!attempt) return;
    const current = () => active.current && tools.current === origin;
    setReactionNotice(null);
    setReactionMutations(reactionWrites.snapshot());
    try {
      await api.toggleReaction(target.kind === "group" ? "ws" : "dm", msgId, emoji);
      if (!current()) return;
      readFence.current.invalidate();
      invalidateExtras();
      const fresh = await load();
      if (current()) reactionWrites.finish(attempt, fresh);
    } catch (e) {
      if (!current()) return;
      if (chatAccessLost(e)) {
        active.current = false;
        readFence.current.invalidate();
        onDenied();
        return;
      }
      const status = e && typeof e === "object" && "status" in e ? e.status : null;
      // These explicit refusals occur before the server writes. For any
      // ambiguous receipt, do not allow a second toggle against stale counts.
      const refused = status === 400 || status === 409 || status === 415;
      reactionWrites.finish(attempt, refused);
      if (!refused) readFence.current.invalidate();
      else toast({
        title: e instanceof Error ? e.message : "Couldn't react",
        status: "error",
        duration: 2500,
      });
    } finally {
      if (current()) setReactionMutations(reactionWrites.snapshot());
    }
  }

  async function reviewReactions() {
    if (!active.current || directTransferVisible.current || !canSend || document.hidden) return;
    const origin = tools.current;
    if (!origin) return;
    const attempts = reactionWrites.review();
    if (!attempts.length) return;
    setReactionNotice(null);
    setReactionMutations(reactionWrites.snapshot());
    readFence.current.invalidate();
    // Historical rows may contain old counts. Reload them explicitly if
    // needed after a current live conversation snapshot has been obtained.
    invalidateExtras();
    const fresh = await load();
    if (!active.current || tools.current !== origin) return;
    reactionWrites.finishReview(attempts, fresh);
    setReactionMutations(reactionWrites.snapshot());
    setReactionNotice(fresh ? "fresh" : "failed");
  }

  async function clearThread() {
    if (!active.current || document.hidden || directTransferVisible.current ||
        !canSend || clearDelivery.phase !== "ready" || sendingRef.current ||
        editing != null || messageDelivery.phase !== "ready" || deleteDelivery.phase !== "ready" ||
        (target.kind === "group" && (!canClearGroup || groupId == null))) return;
    const origin = tools.current;
    if (!origin) return;
    const operation = clearDelivery.confirm(async () => {
      if (target.kind === "group" && groupId != null)
        await api.clearGroupChat(groupId);
      else if (target.kind === "dm") await api.clearDm(target.userId, orgId);
    });
    if (!operation) return;
    setClearNotice("pending");
    try {
      const result = await operation;
      if (!active.current || tools.current !== origin || result === "blocked") return;
      if (result === "refused") {
        // A manager-only group action can be forbidden even for a user who
        // still has valid read access. Let the scoped GET decide that access.
        await refreshUnconfirmedClear(true);
        return;
      }
      if (result === "unconfirmed") {
        // Replaying a timed-out whole-conversation DELETE could also erase
        // messages that arrived *after* the original confirmation.
        setClearNotice("unconfirmed");
        return;
      }
      setClearNotice(null);
      readFence.current.invalidate();
      tools.current?.history.clearConfirmed();
      tools.current?.search.clear();
      stopAttachments();
      if (!replyUncertain) cancelReply();
      setLiveMessages([]);
      prevNewest.current = null;
      void load();
      toast({
        title: "Conversation cleared",
        status: "success",
        duration: 1800,
      });
    } catch (e) {
      if (!active.current || tools.current !== origin) return;
      if (e && typeof e === "object" && "status" in e && e.status === 401) {
        active.current = false;
        readFence.current.invalidate();
        onDenied();
        return;
      }
      setClearNotice(null);
      toast({title: "Could not clear conversation", status: "error", duration: 3000});
    }
  }

  async function refreshUnconfirmedClear(refused = clearNotice === "permission-unknown") {
    const origin = tools.current;
    if (!origin || !active.current || clearDelivery.phase !== "unconfirmed") return;
    setClearNotice(refused ? "checking-permission" : "checking");
    const fresh = await clearDelivery.refresh(async () => {
      readFence.current.invalidate();
      return await load() && active.current && tools.current === origin;
    });
    if (!active.current || tools.current !== origin) return;
    if (fresh) {
      // Old pages may contain messages erased by the uncertain operation.
      if (!refused) invalidateExtras();
      setClearNotice(refused ? "refused" : "review");
    } else setClearNotice(refused ? "permission-unknown" : "failed");
  }

  function stageFiles(files: File[], pasted = false) {
    const eligible = () => active.current && !document.hidden && !directTransferVisible.current &&
      canSend && !voice.current && !sendingRef.current && messageDelivery.phase === "ready" && !replyUncertain && editing == null;
    void attachmentBatch.run(files, {
      eligible,
      progress: (index, total) => { setUploadNotice(""); setUploadStep({ index, total }); },
      upload: (file, signal) => api.uploadChatImage(file, orgId, convo, signal),
      ready: (file, { url }) => {
        const image = file.type.startsWith("image/");
        const label = pasted ? "image" : file.name;
        const markdown = formatChatAttachment(label, url, image);
        setPends(prev => [...prev, { kind: image ? "image" : "file", name: file.name, markdown }]);
      },
      failed: (file, error) => {
        if (chatAccessLost(error)) { active.current = false; readFence.current.invalidate(); onDenied(); return; }
        setUploadNotice(`Could not attach ${file.name}. The remaining files were not added. Review attachments or choose files again.`);
      },
      finished: () => { if (active.current) setUploadStep(null); },
    });
  }

  // Text pastes retain their normal browser behavior. An image is always
  // staged, never posted; pending uploads are never restarted by a send.
  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    for (const item of Array.from(e.clipboardData?.items ?? [])) {
      if (!item.type.startsWith("image/")) continue;
      const file = item.getAsFile();
      if (!file) continue;
      e.preventDefault();
      const ext = item.type.split("/")[1] || "png";
      stageFiles([new File([file], `pasted-${Date.now()}.${ext}`, {type: item.type})], true);
      return;
    }
  }

  function abandonRecording() {
    const capture = voice.current;
    voice.current = null;
    capture?.discard();
    voiceUpload.current?.abort();
    voiceUpload.current = null;
    setVoicePhase("idle");
    setRecSeconds(0);
  }

  // The browser may grant permission after the user leaves and returns. The
  // per-gesture object is checked along with the current conversation/visibility.
  function toggleRecording() {
    if (attachmentBatch.busy || !active.current || document.hidden || !canSend || messageLocked || sendingRef.current || editing != null || pins.state.open || searchOpen || directTransferVisible.current) return;
    if (voice.current) { if (voicePhase === "recording") voice.current.finish(); return; }
    const current = () => active.current && !document.hidden && voice.current === capture;
    const capture = createVoiceNoteCapture({
      current,
      acquire: () => navigator.mediaDevices.getUserMedia({ audio: true }),
      recorder: stream => {
        const mime = ["audio/webm", "audio/ogg", "audio/mp4"].find(v => MediaRecorder.isTypeSupported(v));
        return new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      },
      now: () => performance.now(),
      tick: fn => { const id = window.setInterval(fn, 500); return () => window.clearInterval(id); },
      recording: seconds => { if (current()) { setVoicePhase("recording"); setRecSeconds(seconds); } },
      discarded: why => {
        if (voice.current !== capture || !active.current) return;
        voice.current = null;
        setVoicePhase("idle"); setRecSeconds(0);
        if (why !== "cancelled") toast({ title: why === "limit" ? "Voice note exceeded the 2-minute or 8 MiB limit."
          : why === "unavailable" ? "Microphone or recording format unavailable." : "Recording interrupted.",
          description: "No voice note was added.", status: "info", duration: 3000 });
      },
      finished: async (blob, ext) => {
        if (!current()) return;
        setVoicePhase("staging");
        const upload = new AbortController();
        voiceUpload.current = upload;
        const name = `voice-${Date.now()}.${ext}`;
        try {
          const { url } = await api.uploadChatImage(new File([blob], name, { type: blob.type }), orgId, convo, upload.signal);
          if (!current() || upload.signal.aborted) return;
          const markdown = formatChatAttachment("Voice note", `${url}?name=${name}`);
          setPends(p => [...p, { kind: "voice", name: "Voice note", markdown }]);
          requestAnimationFrame(() => inputRef.current?.focus());
        } catch {
          if (current() && !upload.signal.aborted)
            toast({ title: "Couldn’t add the voice note", status: "error", duration: 3000 });
        } finally {
          if (voice.current === capture) {
            voice.current = null; voiceUpload.current = null;
            if (active.current) { setVoicePhase("idle"); setRecSeconds(0); }
          }
        }
      },
    });
    voice.current = capture;
    setVoicePhase("asking");
    void capture.start();
  }

  // Grow the input with its content (up to maxH) so long drafts don't scroll
  // inside a single-row box.
  function autoGrow() {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }

  // Detect an in-progress "@mention" ending at the caret so we can autocomplete.
  function onDraftChange(e: ChangeEvent<HTMLTextAreaElement>) {
    if (messageDelivery.phase !== "ready" || editDelivery.phase !== "ready" || sendingRef.current) return;
    if (messageNotice === "review") setMessageNotice(null);
    const v = e.target.value;
    assignDraft(v);
    autoGrow();
    setMention(mentionAt(v, e.target.selectionStart, e.target.selectionEnd));
    setMentionIndex(0);
    // Throttled "typing" ping (skip while editing an existing message).
    if (editing == null && canSend) {
      const now = Date.now();
      if (now - lastTypingPing.current > 2000) {
        lastTypingPing.current = now;
        if (target.kind === "group" && groupId != null)
          api.pingTypingGroup(groupId);
        else if (target.kind === "dm") api.pingTypingDm(target.userId, orgId);
      }
    }
  }

  const peerId = target.kind === "dm" ? target.userId : null;
  const mentionList = useMemo(
    () =>
      mention ? mentionChoices(members, me.email, peerId, mention.query) : [],
    [mention, members, me.email, peerId],
  );
  const activeIndex = Math.min(mentionIndex, mentionList.length - 1);
  useLayoutEffect(() => {
    const next = pendingCaret.current;
    pendingCaret.current = null;
    if (next?.value === draft && inputRef.current) {
      const input = inputRef.current;
      if (next.focus === input && active.current && !input.disabled) input.focus({ preventScroll: true });
      input.setSelectionRange(next.caret, next.caret);
      autoGrow();
    }
  }, [draft]);

  function rememberEmojiSelection() {
    const element = inputRef.current;
    emojiSelection.current = null;
    // The textarea keeps its selection when focus goes to the menu button.
    // Capture it before menu items receive focus, rather than appending to
    // the end or trusting a selection from an earlier composer state.
    if (!element || element.value !== draftValue.current || !active.current || !canSend ||
        element.disabled || sendingRef.current || messageLocked ||
        messageDelivery.phase !== "ready" || editDelivery.phase !== "ready") return;
    emojiSelection.current = { element, value: element.value,
      start: element.selectionStart, end: element.selectionEnd,
      mode: draftMode.current, replyId, editing };
  }

  function chooseEmoji(emoji: string) {
    const selection = emojiSelection.current;
    emojiSelection.current = null;
    const element = inputRef.current;
    if (!selection || !element || selection.element !== element ||
        selection.value !== element.value || selection.value !== draftValue.current ||
        selection.mode !== draftMode.current || selection.replyId !== replyId || selection.editing !== editing ||
        !active.current || !canSend || element.disabled || messageLocked || sendingRef.current ||
        messageDelivery.phase !== "ready" || editDelivery.phase !== "ready") return;
    const next = insertComposerEmoji(selection.value, selection.start, selection.end, emoji);
    if (!next) return;
    setMention(null);
    if (next.value === draftValue.current) {
      element.focus({ preventScroll: true });
      element.setSelectionRange(next.caret, next.caret);
    } else {
      pendingCaret.current = { ...next, focus: element };
      assignDraft(next.value);
    }
  }

  function insertMention(label: string) {
    const el = inputRef.current;
    if (
      !mention || !el || draft !== el.value ||
      el.selectionStart !== mention.caret || el.selectionEnd !== mention.caret
    ) {
      setMention(null);
      return;
    }
    const next = replaceMention(draft, mention, label);
    if (next.value === draft) el.setSelectionRange(next.caret, next.caret);
    else pendingCaret.current = next;
    assignDraft(next.value);
    setMention(null);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // A Japanese/Chinese/Korean IME owns these keys while choosing a character.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === "Escape") {
      if (mention) {
        e.preventDefault();
        setMention(null);
      } else if (editing != null) cancelEdit();
      return;
    }
    if (
      mention && activeIndex >= 0 &&
      !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey
    ) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setMentionIndex((activeIndex + step + mentionList.length) % mentionList.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        insertMention(mentionList[activeIndex].label);
        return;
      }
    }
    // Enter-to-send setting: Enter sends (Shift+Enter = new line); when off,
    // Enter makes a new line and Ctrl/Cmd+Enter sends.
    if (e.key === "Enter") {
      if (!e.shiftKey && prefs.enterToSend) {
        e.preventDefault();
        send();
      } else if ((e.ctrlKey || e.metaKey) && !prefs.enterToSend) {
        e.preventDefault();
        send();
      }
    }
  }

  // Derive personal emphasis from rendered message text, not raw Markdown.
  const mentionPlugin = useMemo(
    () => makeChatMentionPlugin(members, me.email, me.name),
    [members, me.name, me.email],
  );
  const rehypePlugins = mentionPlugin
    ? [chatRepositoryReferences, mentionPlugin]
    : [chatRepositoryReferences];

  const title =
    target.kind === "group"
      ? groupName || "Group"
      : peer
        ? peer.name || peer.email
        : "Direct message";
  const peerPresence = peer ? presence[peer.id] : undefined;
  const groupMemberCountFinal = groupMemberCount ?? members.length;
  const subtitle =
    target.kind === "group"
      ? `${groupMemberCountFinal} member${groupMemberCountFinal === 1 ? "" : "s"} · Markdown supported`
      : peerPresence
        ? peerPresence.online
          ? "Active now"
          : `Last seen ${relTime(peerPresence.last_seen)}`
        : (peer?.email ?? "");
  const canClear = target.kind === "group" ? !!canClearGroup : true;

  // Members currently typing (server already excludes me), for the footer line.
  const typingNames = typing
    .map((id) => members.find((m) => m.id === id))
    .filter((m): m is Member => !!m && m.email !== me.email)
    .map((m) => m.name || m.email);

  return (
    <Flex
      flex={1}
      minW={0}
      direction="column"
      overflow="hidden"
      bgColor={wall.url ? wall.color : undefined}
      bg={!wall.url ? "surface.panel" : undefined}
      style={
        wall.url
          ? {
              backgroundImage: `url("${wall.url}")`,
              backgroundSize: "cover",
              backgroundPosition: "center",
              backgroundRepeat: "no-repeat",
            }
          : undefined
      }
    >
      <Flex
        align="center"
        justify="space-between"
        gap={3}
        px={4}
        py={2}
        borderBottom="1px solid"
        borderColor="surface.border"
        bg="surface.panel"
        flexShrink={0}
      >
        <Flex align="center" gap={2.5} minW={0}>
          {peer ? (
            <Box position="relative" flexShrink={0}>
              <ChatAvatar name={peer.name || peer.email} size={32} />
              <Box
                position="absolute"
                bottom="-1px"
                right="-1px"
                boxSize="11px"
                borderRadius="full"
                bg={peerPresence?.online ? "state.ok" : "ink.subtle"}
                border="2px solid"
                borderColor="surface.panel"
              />
            </Box>
          ) : (
            <Center
              flexShrink={0}
              boxSize="32px"
              borderRadius="md"
              sx={{ background: "linear-gradient(135deg, #6b5bff 0%, #5b4bd6 100%)" }}
              color="white"
            >
              <Icon as={VscComment} boxSize="17px" />
            </Center>
          )}
          <Box minW={0}>
            <Text textStyle="eyebrow" color="accent.base" mb="2px">
              {target.kind === "group" ? "Workspace chat" : "Direct message"}
            </Text>
            <Text
              fontSize="14px"
              fontWeight={650}
              letterSpacing="-0.015em"
              color="ink.base"
              isTruncated
            >
              {title}
            </Text>
          </Box>
        </Flex>
        {/* Settings moved to the sidebar next to the wallpaper picker. */}
        <Flex align="center" gap={{ base: 1, md: 2.5 }} flexShrink={0}>
          <Box textAlign="right" display={{ base: "none", sm: "block" }}>
            <Text
              fontSize="10.5px"
              color={peerPresence?.online ? "state.ok" : "ink.subtle"}
              isTruncated
              maxW="220px"
            >
              {subtitle}
            </Text>
          </Box>
          {target.kind === "group" && groupId != null && (
            <GroupAgentPanel
              key={groupId}
              groupId={groupId}
              canManage={!!canClearGroup}
              requesterId={members.find((m) => m.email === me.email)?.id}
            />
          )}
          <GroupPinsToggle controls={pins} />
          <DirectDmTransferControl
            scope={directTransferScope}
            enabled={canSend && reactionVisible}
            onOpenChange={onDirectTransferOpen}
            beforeOpen={()=>{
              // A modal overlays the conversation. Stop pending microphone
              // capture, close search and prevent background read markers.
              stopAttachments();
              if (voice.current) abandonRecording();
              pins.close();
              tools.current?.search.clear();
              setOriginalReply(null);
              setSearchOpen(false);
              onDirectTransferOpen(true);
            }}
          />
          <IconButton aria-label="Search this conversation" title="Search this conversation"
            icon={<VscSearch />} size="sm" variant="ghost" color="ink.muted"
            isDisabled={!canSend} onClick={() => {
              stopAttachments();
              if (voice.current) abandonRecording();
              pins.close();
              setOriginalReply(null);
              setSearchOpen(true);
            }} />
          {alertMode && <ConversationAlertControl
            mode={alertMode.mode}
            disabled={!canSend}
            onChange={(mode) => {
              if (active.current && canSend) alertMode.setMode(mode);
            }}
          />}
          {/* Always reserve the slot so showing/hiding it never reflows the header. */}
          <Tooltip
            label={target.kind === "group" ? "Clear chat" : "Clear conversation"}
            maxW="200px"
          >
            <IconButton
              aria-label="Clear conversation"
              icon={<VscClearAll />}
              size="sm"
              variant="ghost"
              color="ink.muted"
              flexShrink={0}
              _hover={{ bg: "surface.hover", color: "state.bad" }}
              visibility={canClear && messages.length > 0 ? "visible" : "hidden"}
              isDisabled={!canClear || !canSend || clearLocked || deleteLocked || messageLocked || sending || editing != null || messages.length === 0}
              onClick={() => {
                if (active.current && clearDelivery.requestConfirmation()) setConfirmClear(true);
              }}
            />
          </Tooltip>
        </Flex>
      </Flex>

      {clearNotice && (
        <Flex align="center" gap={2} px={4} py={2} flexWrap="wrap">
          <Text role="status" fontSize="sm" flex="1" minW="160px">
            {clearNotice === "pending" ? "Clearing conversation…" :
              clearNotice === "review" ? "Conversation refreshed. Review its messages before deciding whether to clear again." :
                clearNotice === "refused" ? "The clear was refused. You still have access to read this conversation." :
                  clearNotice === "checking-permission" ? "The clear was refused. Checking conversation access…" :
                    clearNotice === "permission-unknown" ? "The clear was refused, and conversation access could not be checked. Review before trying again." :
                      clearNotice === "checking" ? "Checking this conversation…" :
                        clearNotice === "failed" ? "Could not refresh the conversation. The clear is still unconfirmed." :
                          "The clear was not confirmed. It may already have happened. Refresh and review the conversation before clearing again."}
          </Text>
          {clearNotice === "review" || clearNotice === "refused" ? (
            <Button type="button" size="sm" onClick={() => setClearNotice(null)}>Dismiss</Button>
          ) : clearNotice !== "pending" && (
            <Button type="button" size="sm" isLoading={clearNotice === "checking" || clearNotice === "checking-permission"}
              onClick={() => { void refreshUnconfirmedClear(); }}>Review conversation</Button>
          )}
        </Flex>
      )}
      {deleteNotice && (
        <Flex align="center" gap={2} px={4} py={2} flexWrap="wrap">
          <Text role="status" fontSize="sm" flex="1" minW="160px">
            {deleteNotice === "pending" ? "Deleting message…" :
              deleteNotice === "refused" ? "The delete was refused. Review the conversation to check the message and your access." :
                deleteNotice === "checking" ? "Checking current conversation…" :
                  deleteNotice === "failed" ? "Could not review the message deletion. Refresh to check its current state." :
                    deleteNotice === "review" ? "Conversation refreshed. Check whether the message is still present; reload older messages if needed." :
                      "Message deletion was not confirmed. It may already have happened. Review before deleting again."}
          </Text>
          {deleteNotice === "review" ? <Button type="button" size="sm" onClick={() => setDeleteNotice(null)}>Dismiss</Button> :
            deleteNotice !== "pending" && <Button type="button" size="sm" isLoading={deleteNotice === "checking"}
              onClick={() => { void reviewDeletion(); }}>Review deletion</Button>}
        </Flex>
      )}
      {authorized && reactionVisible && !directTransferOpen && (reactionReviewNeeded || reactionNotice === "fresh") && (
        <Flex align="center" gap={2} px={4} py={2} flexWrap="wrap">
          <Text role="status" fontSize="sm" flex="1" minW="160px">
            {reactionReviewing ? "Checking current reactions…" :
              reactionReviewNeeded ? (reactionNotice === "failed"
                ? "Couldn't refresh reactions. Review the conversation before changing the affected reactions again."
                : "A reaction change or its latest count wasn't confirmed. Review before changing it again.")
              : "Conversation refreshed. Check your selected reactions before trying again; reload older messages if needed."}
          </Text>
          {reactionReviewNeeded ? (
            <Button type="button" size="sm" isLoading={reactionReviewing}
              onClick={() => { void reviewReactions(); }}>Review reactions</Button>
          ) : <Button type="button" size="sm" onClick={() => setReactionNotice(null)}>Dismiss</Button>}
        </Flex>
      )}
      {imagePreview && imagePreviewAdmitted && <ChatImagePreviewDialog
        key={`${imagePreview.reference.message}:${imagePreview.reference.locator}`}
        reference={imagePreview.reference} source={imagePreview.source}
        onClose={() => closeImagePreview(true)} />}
      <GroupPinsPanel controls={pins} />
      {searchOpen && (originalReply
        ? showOriginalDialog && reactionLifetime && <ReplyOriginalDialog
          key={`${originalReply.replyId}:${originalReply.parentId}`}
          scope={reactionLifetime} reference={originalReply} admitted={originalAdmitted}
          onDenied={() => { active.current = false; readFence.current.invalidate(); onDenied(); }}
          onClose={() => { setOriginalReply(null); setSearchOpen(false); }} />
        : <ConversationSearch view={search} context={searchContext}
          openContext={id => { void tools.current?.searchContext.open(id); }}
          closeContext={() => { tools.current?.searchContext.clear(); }}
          submit={term => { void tools.current?.search.submit(term); }}
          older={() => { void tools.current?.search.continueOlder(); }}
          close={() => { tools.current?.search.clear(); setSearchOpen(false); }}>
          {authorized && reactionVisible && !directTransferOpen && <LoadedConversationFiles
            timeline={scrollRef} messages={messages} jump={file => {
              const timeline = scrollRef.current;
              if (!active.current || document.hidden || !timeline || !loadedChatFileRow(timeline, file)) return false;
              tools.current?.search.clear();
              setSearchOpen(false);
              requestAnimationFrame(() => {
                if (!active.current || document.hidden || scrollRef.current !== timeline) return;
                const row = loadedChatFileRow(timeline, file);
                row?.focus({ preventScroll: true });
                row?.scrollIntoView({ block: "center" });
              });
              return true;
            }} />}
          {authorized && reactionVisible && !directTransferOpen && <LoadedConversationReplies
            messages={messages} jump={target => {
              const timeline = scrollRef.current, scope = tools.current?.scope;
              const current = () => active.current && !document.hidden && !directTransferVisible.current &&
                !!scope && !scope.signal.aborted && scope.isCurrent() && tools.current?.scope === scope &&
                scrollRef.current === timeline;
              if (!current() || !loadedReplyTargetRow(timeline, currentReplyRows.current, target)) return false;
              tools.current?.search.clear();
              setSearchOpen(false);
              requestAnimationFrame(() => {
                if (!current()) return;
                const row = loadedReplyTargetRow(timeline, currentReplyRows.current, target);
                row?.focus({ preventScroll:true });
                row?.scrollIntoView({ block:"center" });
              });
              return true;
            }} />}
        </ConversationSearch>)}
      <Flex flex={1} minH={0} position="relative">
        <Box
          ref={scrollRef as never}
          onScroll={onScroll}
          flex={1}
          minW={0}
          overflowY="auto"
          overflowX="hidden"
          px={{ base: 2, md: 4 }}
          py={3}
        >
          {(history?.canLoadOlder || history?.status === "loading") && (
            <Center mb={2}>
              <Button size="sm" variant="ghost" isLoading={history.status === "loading"}
                onClick={() => { void tools.current?.history.loadOlder(); }}>Load older messages</Button>
            </Center>
          )}
          {history?.windowReset && <Text role="status" textAlign="center" fontSize="sm">The conversation changed. Load older messages again.</Text>}
          {history?.message && <Text role="status" textAlign="center" fontSize="sm">{history.message}</Text>}
          {messages.length === 0 ? (
            <Center flexDirection="column" gap={3} py={20} color="ink.muted">
              <Icon as={VscComment} fontSize="3xl" color="ink.subtle" />
              <Text fontSize="sm">
                {canSend
                  ? "No messages yet. Say hello 👋"
                  : "Pick a conversation to start."}
              </Text>
            </Center>
          ) : (
            <Flex direction="column">
              {messages.map((m, i) => {
                const parentId = replyParentId(m);
                const mine = m.email === me.email;
                const label = m.author || m.email;
                const prev = messages[i - 1];
                const newDay = !prev || !sameDay(prev.created_at, m.created_at);
                // Group consecutive messages from the same author (within 5 min, same
                // day): hide the repeated avatar/name and tighten spacing, WhatsApp-style.
                const grouped =
                  !!prev &&
                  !newDay &&
                  prev.email === m.email &&
                  m.created_at - prev.created_at < 300;
                // The timestamp and author sit in the row header, so the bubble
                // carries nothing but the message.
                const metaText = `${m.edited_at ? "edited · " : ""}${timeOf(m.created_at)}`;

                const anchoredRoom=activeMessageMenu?.messageId===m.id?activeMessageMenu.room:null;
                const actions = (
                  <Box flexShrink={0} alignSelf="center">
                    <Menu isLazy lazyBehavior="keepMounted" placement={`${anchoredRoom?.side??"top"}-${mine?"end":"start"}`}
                      flip={false} gutter={MESSAGE_MENU_GUTTER} boundary={messageMenuBoundary} modifiers={messageMenuModifiers}
                      onClose={()=>clearMessageMenu(m.id)}>
                      {({ isOpen, onClose, forceUpdate }) => <>
                      <MenuButton
                        as={IconButton}
                        type="button"
                        // Keyboard focus enters Chakra's popup asynchronously.
                        // Tab at the still-focused trigger must close it too.
                        onKeyDown={(event) => {
                          if (!isOpen && ["Enter", " ", "ArrowUp", "ArrowDown"].includes(event.key) &&
                              !prepareMessageMenu(m.id,event.currentTarget)) {
                            event.preventDefault();
                            explainMenuSpace();
                            return;
                          }
                          if (isOpen && event.key === "Tab") onClose();
                        }}
                        onClick={(event) => {
                          if (!isOpen && !prepareMessageMenu(m.id,event.currentTarget)) { event.preventDefault(); explainMenuSpace(); }
                        }}
                        aria-label={`Message actions for message ${m.id}`}
                        title={menuUsable ? "Message actions" : "Expand the conversation to use message actions"}
                        icon={<Icon as={VscEllipsis} boxSize="18px" />}
                        size="sm"
                        variant="ghost"
                        color="ink.subtle"
                        w={{ base: "44px", md: "32px" }}
                        h={{ base: "44px", md: "32px" }}
                        minW={0}
                        opacity={0}
                        _groupHover={{ opacity: 1 }}
                        _focusVisible={{ opacity: 1 }}
                        _expanded={{ opacity: 1, bg: "surface.hover" }}
                        sx={{ "@media (hover: none), (any-pointer: coarse)": { opacity: 1, width: "44px", height: "44px" } }}
                      />
                      <Portal>
                        <MessageMenuList
                          open={isOpen}
                          dismiss={onClose}
                          room={anchoredRoom}
                          reposition={forceUpdate}
                          aria-label={`Actions for message ${m.id}`}
                          minW="0"
                          w={`${anchoredRoom?.width ?? 0}px`}
                          maxH={`${anchoredRoom?.height ?? 0}px`}
                          overflowY="auto"
                          overflowX="hidden"
                          p="3px"
                          borderRadius="md"
                          sx={{
                            "& [role=menuitem]": {
                              minHeight: "34px", minWidth: 0, width: "100%", marginInline: 0,
                              padding: "4px 8px", fontSize: "13px",
                            },
                            "& [data-quick-reaction]": { padding: 0, fontSize: "16px" },
                            "& .chakra-menu__icon-wrapper": { fontSize: "16px", marginInlineEnd: "8px" },
                            "@media (hover: none), (any-pointer: coarse)": {
                              // Keep all six 44px reaction targets when a
                              // short touch pane scrolls; avoid a classic
                              // scrollbar consuming the row's inner width.
                              scrollbarWidth: "none",
                              "&::-webkit-scrollbar": { display: "none" },
                              "& [role=menuitem]": { minHeight: "44px" },
                              "& [data-quick-reaction]": { fontSize: "18px" },
                            },
                          }}
                        >
                          <ReactionItems
                            disabled={!canSend || !reactionVisible || directTransferOpen || reactionMutations[m.id]?.pending || reactionMutations[m.id]?.review}
                            onPick={(e) => react(m.id, e)}
                          />
                          <MenuDivider my={1} />
                          <MenuItem type="button" icon={<VscReply />} aria-label={`Reply to message ${m.id}`}
                            borderRadius="md"
                            isDisabled={!!uploadStep || sending || messageLocked || editing != null || replyUncertain}
                            onClick={() => chooseReply(m.id)}>Reply</MenuItem>
                          <GroupPinMessageItem controls={pins} messageId={m.id} />
                          <CopyMenuItem text={m.body} />
                          {mine && (
                            <>
                              {!m.poll && <MenuItem
                                type="button"
                                aria-label="Edit message"
                                icon={<Icon as={LuPencil} />}
                                borderRadius="md"
                                isDisabled={!!uploadStep || sending || messageLocked || deleteLocked || clearLocked}
                                onClick={() => startEdit(m)}
                              >Edit message</MenuItem>}
                              <MenuItem
                                type="button"
                                aria-label="Delete message"
                                icon={<Icon as={LuTrash2} />}
                                borderRadius="md"
                                color="state.bad"
                                isDisabled={sending || editing != null || messageLocked || deleteLocked || clearLocked}
                                onClick={() => setConfirmDel(m.id)}
                              >Delete message</MenuItem>
                            </>
                          )}
                        </MessageMenuList>
                      </Portal>
                      </>}
                    </Menu>
                  </Box>
                );

                // Single-attachment messages render as sleek one-piece cards
                // (image fills the bubble edge-to-edge; voice/file get a compact
                // row) instead of a markdown card nested inside the bubble.
                const att = m.poll ? null : singleChatAttachment(m.body);
                // Rendered rows come from the server. Presence tells us
                // nothing about whether somebody has opened this message.
                const sent = mine && (
                  <Box as="span" role="img" aria-label="Sent" title="Sent" display="inline-flex">
                    <Icon as={VscCheck} boxSize="9px" aria-hidden="true" />
                  </Box>
                );

                // Author and time sit ABOVE the bubble (channel style), not
                // inside it — the bubble carries only the message.
                const header = (
                  <Flex
                    align="baseline"
                    gap={1.5}
                    mb="4px"
                    px="2px"
                    justify={mine ? "flex-end" : "flex-start"}
                  >
                    <Text
                      fontSize="12px"
                      fontWeight={650}
                      letterSpacing="-0.01em"
                      color={mine ? "brand.300" : `hsl(${hueOf(m.email)}, 62%, 66%)`}
                      isTruncated
                      maxW="180px"
                    >
                      {mine ? "You" : label}
                    </Text>
                    <Text fontSize="10px" color="ink.subtle" flexShrink={0} textStyle="num">
                      {metaText}
                    </Text>
                    {sent}
                  </Flex>
                );

                const bubble = (
                  <Box maxW={{ base: "82%", md: "68%" }} minW={0}
                    data-chat-file-locator={att?.url} data-chat-file-kind={att?.kind} data-chat-file-name={att?.name}>
                    {header}
                    {att && att.kind === "image" ? (
                      <Box
                        position="relative"
                        borderRadius="12px"
                        overflow="hidden"
                        boxShadow="0 1px 1px rgba(0,0,0,0.14)"
                      >
                        <MediaImage key={att.url} src={att.url} name={att.name}
                          previewBlocked={imagePreviewBlocked}
                          onPreview={(opener, source) => openImagePreview(m.id, att.url, opener, source)} />
                      </Box>
                    ) : (
                      <Box
                        position="relative"
                        // Mine is a violet gradient rather than a flat fill, so
                        // your own words read as yours before you read them.
                        sx={
                          mine
                            ? {
                                background:
                                  "linear-gradient(135deg, #6b5bff 0%, #5b4bd6 100%)",
                              }
                            : {
                                "&:has(.mention-me)": {
                                  borderColor: "brand.400",
                                  boxShadow: "0 0 0 1px var(--chakra-colors-brand-400)",
                                },
                              }
                        }
                        bg={mine ? undefined : "chat.incoming"}
                        color={mine ? "white" : "chat.incomingText"}
                        border="1px solid"
                        borderColor={mine ? "transparent" : "chat.incomingBorder"}
                        boxShadow="0 1px 1px rgba(0,0,0,0.14)"
                        borderRadius="12px"
                        borderTopLeftRadius={mine ? "12px" : "4px"}
                        borderTopRightRadius={mine ? "4px" : "12px"}
                        px="11px"
                        py="6px"
                        fontSize={fontSize}
                      >
                        <Box position="relative" zIndex={1}>
                          {m.poll && target.kind === "group" && groupId != null ? (
                            <PollCard
                              groupId={groupId}
                              messageId={m.id}
                              question={m.body}
                              poll={m.poll}
                              enabled={groupMemberCount != null && canSend}
                              onChanged={() => { readFence.current.invalidate(); invalidateExtras(); void load(); }}
                            />
                          ) : att ? (
                            att.kind === "voice" ? (
                              <AudioBubble src={att.url} mine={mine} />
                            ) : (
                              <Box
                                as="button"
                                display="block"
                                w="full"
                                textAlign="left"
                                cursor="pointer"
                                onClick={() => {
                                  // Files download directly; navigating to the
                                  // URL would just render it in a new tab.
                                  api
                                    .downloadChatAttachment(att.url, att.name)
                                    .catch(() =>
                                      toast({
                                        title: "Download failed",
                                        status: "error",
                                        duration: 3000,
                                      }),
                                    );
                                }}
                              >
                                <Flex align="center" gap={2.5} py={1}>
                                  <Center
                                    boxSize="38px"
                                    borderRadius="10px"
                                    bg={
                                      mine ? "whiteAlpha.250" : "blackAlpha.200"
                                    }
                                    color={mine ? "white" : "ink.base"}
                                    flexShrink={0}
                                  >
                                    <Icon as={LuFileText} boxSize="18px" />
                                  </Center>
                                  <Box minW={0} flex={1}>
                                    <Text
                                      fontSize={fontSize}
                                      fontWeight={600}
                                      color={mine ? "white" : "ink.base"}
                                      isTruncated
                                    >
                                      {att.name}
                                    </Text>
                                    <Text
                                      fontSize="xs"
                                      color={
                                        mine ? "whiteAlpha.700" : "ink.subtle"
                                      }
                                    >
                                      Tap to download
                                    </Text>
                                  </Box>
                                  <Icon
                                    as={LuDownload}
                                    boxSize="16px"
                                    color={
                                      mine ? "whiteAlpha.800" : "ink.muted"
                                    }
                                    flexShrink={0}
                                  />
                                </Flex>
                              </Box>
                            )
                          ) : (
                            <Box
                              sx={{
                                ...mdSx,
                                "& > p": { display: "inline" },
                                "& .mention": {
                                  fontWeight: 700,
                                  color: mine
                                    ? "white"
                                    : "var(--chakra-colors-brand-300)",
                                },
                                "& .mention-me": {
                                  bg: mine
                                    ? "whiteAlpha.300"
                                    : "var(--chakra-colors-accent-tint)",
                                  borderRadius: "4px",
                                  px: "3px",
                                },
                              }}
                            >
                              <ReactMarkdown
                                remarkPlugins={[remarkGfm]}
                                rehypePlugins={rehypePlugins}
                                components={markdownComponents}
                              >
                                {m.body}
                              </ReactMarkdown>
                            </Box>
                          )}
                        </Box>
                      </Box>
                    )}
                    {reactionVisible && !directTransferOpen && authorized && reactionLifetime &&
                      ((m.reactions?.length ?? 0) > 0 || (m.reaction_overflow ?? 0) > 0) && (
                      <ReactionOverflow
                        scope={{
                          ...reactionLifetime,
                          messageId: m.id,
                          isCurrent: () => reactionLifetime.isCurrent() && !document.hidden,
                        }}
                        snapshot={m}
                        paged={usesReactionPages(m)}
                        mutation={reactionMutations[m.id] ?? {pending:false,review:false,revision:0}}
                        alignEnd={mine}
                        onToggle={(emoji) => react(m.id, emoji)}
                        onAccessLost={() => {
                          if (!active.current) return;
                          active.current = false;
                          readFence.current.invalidate();
                          onDenied();
                        }}
                      />
                    )}
                  </Box>
                );

                return (
                  <Fragment key={m.id}>
                    {newDay && (
                      <Center my={4}>
                        <Text
                          px={3}
                          py={1}
                          fontSize="11px"
                          fontWeight={600}
                          color="ink.muted"
                          bg="surface.panel"
                          border="1px solid"
                          borderColor="chat.incomingBorder"
                          borderRadius="full"
                          boxShadow="0 1px 1px rgba(0,0,0,0.12)"
                        >
                          {dayLabel(m.created_at)}
                        </Text>
                      </Center>
                    )}
                    {openingAnchorVisible && openingAnchor === m.id && (
                      <Center role="separator" aria-label="New when opened in loaded messages" my={3}>
                        <Text fontSize="xs" fontWeight={600} color="ink.muted" px={3} py={1}
                          borderRadius="full" bg="surface.panel" border="1px solid" borderColor="surface.border">
                          New when opened
                        </Text>
                      </Center>
                    )}
                    {parentId != null && <Box textAlign={mine ? "right" : "left"}>
                      {timelineIds.has(parentId) ? <Button size="xs" variant="link" title="Show original message"
                        onClick={() => {
                          const original = scrollRef.current?.querySelector<HTMLElement>(`[data-chat-row="${parentId}"]`);
                          original?.focus({ preventScroll: true });
                          original?.scrollIntoView({ block: "center" });
                        }}>Reply to message #{parentId}</Button> :
                        <Button size="xs" variant="link" aria-label={`View original message #${parentId}`}
                          isDisabled={!canSend || !reactionLifetime}
                          onClick={() => {
                            const reference = { replyId: m.id, parentId };
                            if (!active.current || !canSend || !reactionLifetime || document.hidden ||
                                directTransferVisible.current || !originalAdmitted(reference)) return;
                            stopAttachments();
                            if (voice.current) abandonRecording();
                            pins.close();
                            tools.current?.search.clear();
                            setOriginalReply(reference);
                            // Share the existing conversation overlay boundary:
                            // context must not become a live seen/read marker.
                            setSearchOpen(true);
                          }}>View original message #{parentId}</Button>}
                    </Box>}
                    <Flex
                      role="group"
                      data-chat-row={m.id}
                      tabIndex={-1}
                      gap={2}
                      align="flex-start"
                      justify={mine ? "flex-end" : "flex-start"}
                      mt={grouped ? "6px" : "14px"}
                      animation={`${msgIn} 0.18s ease`}
                    >
                      {mine ? (
                        <>
                          {actions}
                          {bubble}
                        </>
                      ) : (
                        <>
                          {/* A grouped run keeps its avatar but dims it, so the
                              column stays aligned and the run still reads as one
                              person talking. */}
                          <Box opacity={grouped ? 0.35 : 1} flexShrink={0}>
                            <ChatAvatar name={label} size={28} />
                          </Box>
                          {bubble}
                          {actions}
                        </>
                      )}
                    </Flex>
                  </Fragment>
                );
              })}
              <div ref={bottomRef} />
            </Flex>
          )}
          {typingNames.length > 0 && <TypingBubble names={typingNames} />}
        </Box>
        {(openingAnchorVisible || showJump) && (
          <HStack position="absolute" bottom="12px" right="16px" spacing={1.5}>
            {openingAnchorVisible && (
              <Tooltip label="Jump to the first new message among the messages loaded when this chat opened. Earlier messages may be outside this window." maxW="260px">
                <Button size="sm" aria-label="Jump to first new message in loaded messages"
                  bg="surface.raised" color="ink.base" boxShadow="pop" border="1px solid"
                  borderColor="surface.border" borderRadius="full" _hover={{ bg: "surface.hover" }}
                  onClick={() => {
                    if (!active.current || !canSend || openingAnchor == null || !timelineIds.has(openingAnchor)) return;
                    const row = scrollRef.current?.querySelector<HTMLElement>(`[data-chat-row="${openingAnchor}"]`);
                    row?.focus({ preventScroll: true });
                    row?.scrollIntoView({ block: "center" });
                  }}>
                  New when opened
                </Button>
              </Tooltip>
            )}
            {showJump && (
              <Tooltip label="Jump to latest">
                <IconButton
                  aria-label="Jump to latest message"
                  icon={<VscArrowDown />}
                  size="sm"
                  className="cx-pop"
                  borderRadius="full"
                  bg="surface.raised"
                  color="ink.base"
                  boxShadow="pop"
                  border="1px solid"
                  borderColor="surface.border"
                  _hover={{ bg: "surface.hover" }}
                  onClick={() => {
                    setShowJump(false);
                    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
                  }}
                />
              </Tooltip>
            )}
          </HStack>
        )}
      </Flex>

      {messageNotice && replyId == null && (
        <Flex align="center" gap={2} px={4} py={2} flexWrap="wrap">
          <Text role="status" fontSize="sm" flex="1" minW="160px">
            {editing != null
              ? (messageNotice === "review" ? "Conversation refreshed. Check whether your edit is already present before saving again; reload older messages if needed."
                : messageNotice === "failed" ? "Could not refresh this conversation. Check the message before saving your edit again."
                : messageNotice === "refused" ? "The edit was refused. Refresh the conversation to check the message and your access."
                : messageNotice === "checking" ? "Checking the current message…"
                : "Saving the edit was not confirmed. Refresh this conversation before saving again.")
              : (messageNotice === "review" ? "Conversation refreshed. Check whether your message appeared before sending it again."
                : messageNotice === "failed" ? "Could not refresh this conversation. Your message may already have been sent."
                : "Message delivery was not confirmed. Refresh this conversation before sending again.")}
          </Text>
          {messageLocked && <Button type="button" size="sm" isLoading={messageNotice === "checking"}
            onClick={() => { void refreshUnconfirmedMessage(); }}>Refresh conversation</Button>}
        </Flex>
      )}
      {replyId != null && (
        <Flex align="center" gap={2} px={4} py={2} bg="surface.panel" flexShrink={0}>
          <Box flex={1}>
            <Text fontSize="sm">Replying to message #{replyId}</Text>
            {replyFeedback && <Text role="status" fontSize="xs" color="ink.muted">{replyFeedback}</Text>}
          </Box>
          {replyUncertain ? <Button size="sm" isDisabled={refreshingReply} isLoading={refreshingReply} onClick={() => { void refreshUncertainReply(); }}>Refresh conversation</Button> :
            <IconButton size="xs" variant="ghost" aria-label="Cancel reply" icon={<VscClose />}
              isDisabled={sending || !!uploadStep} onClick={() => { if (!attachmentBatch.busy) cancelReply(true); }} />}
        </Flex>
      )}
      {editing != null && (
        <Flex
          align="center"
          gap={2}
          px={4}
          py={1.5}
          bg="surface.panel"
          borderTop="1px solid"
          borderColor="surface.border"
          flexShrink={0}
        >
          <Icon as={LuPencil} color="ink.muted" fontSize="xs" />
          <Text fontSize="xs" color="ink.muted" flex={1}>
            {messageLocked || sending ? "Editing message" : timelineIds.has(editing)
              ? "Editing message · press Esc to cancel"
              : "Message is not loaded. Reload older messages or cancel."}
          </Text>
          <IconButton
            aria-label="Cancel edit"
            icon={<VscClose />}
            size="xs"
            variant="ghost"
            color="ink.muted"
            isDisabled={messageLocked || sending}
            onClick={cancelEdit}
          />
        </Flex>
      )}

      <Box
        as="form"
        position="relative"
        px={4}
        py={2.5}
        flexShrink={0}
        // Transparent so the wallpaper shows through below the composer pill.
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          send();
        }}
      >
        {mention && mentionList.length > 0 && (
          <Box
            id={mentionMenuId}
            role="listbox"
            aria-label="People to mention"
            position="absolute"
            bottom="calc(100% - 4px)"
            left={4}
            maxW="320px"
            bg="surface.panel"
            border="1px solid"
            borderColor="surface.borderStrong"
            borderRadius="md"
            boxShadow="lg"
            overflow="hidden"
            zIndex={10}
          >
            {mentionList.map((mm, i) => (
              <Flex
                key={mm.id}
                id={`${mentionMenuId}-${mm.id}`}
                role="option"
                aria-selected={i === activeIndex}
                align="center"
                gap={2}
                px={3}
                py={1.5}
                cursor="pointer"
                bg={i === activeIndex ? "surface.hover" : "transparent"}
                _hover={{ bg: "surface.hover" }}
                onMouseDown={(e: ReactMouseEvent) => e.preventDefault()}
                onClick={() => insertMention(mm.label)}
              >
                <Text fontSize="sm" color="ink.base">
                  {mm.label}
                </Text>
                {mm.handle !== mm.label && (
                  <Text fontSize="xs" color="ink.subtle" isTruncated>
                    @{mm.handle}
                  </Text>
                )}
              </Flex>
            ))}
          </Box>
        )}
        {draftBank && (draft.length > 0 || pends.length > 0 || replyId != null || editing != null || recording) && (
          <Flex align="center" justify="space-between" flexWrap="wrap" gap={1} mb={1}>
            <Box flex="1" minW="180px">
              {replyId != null || editing != null ? (
                <Text fontSize="xs" color="ink.muted">Reply and edit changes are not kept when you leave; an earlier new-message draft may be restored.</Text>
              ) : draft.length > 0 && (
                <Text role="status" fontSize="xs" color="ink.muted">
                  {draftRetention === "saved" ? "Text draft kept in this workspace while open."
                    : draftRetention === "too-large" ? "Draft is too long to keep when leaving."
                    : draftRetention === "capacity" ? "Draft storage is full. This text won't be kept when leaving."
                    : draftRetention === "submitted" ? "Submitted text won't be restored after leaving."
                    : "This text won't be kept when leaving."}
                </Text>
              )}
              {(pends.length > 0 || recording) && <Text fontSize="xs" color="ink.muted">Attachments and voice notes are not kept when leaving.</Text>}
            </Box>
            {replyId == null && editing == null && draft.length > 0 && (
              <Button size="xs" variant="ghost" minH={{base:"44px",md:"24px"}} isDisabled={sending || messageLocked}
                aria-label="Discard text draft" onClick={() => { assignDraft(""); clearRetainedDraft(); setMention(null); setMessageNotice(null); }}>
                Discard text
              </Button>
            )}
          </Flex>
        )}
        {(uploadStep || uploadNotice) && <Flex align="center" gap={2} mb={2} flexWrap="wrap">
          <Text role="status" fontSize="sm" flex="1" minW="160px">{uploadStep
            ? `Preparing attachment ${uploadStep.index} of ${uploadStep.total}…` : uploadNotice}</Text>
          {uploadStep && <Button size="sm" type="button" onClick={stopAttachments}>Cancel upload</Button>}
        </Flex>}
        {/* Attachment chips — the visible "files attached" strip above the
            input. Each chip has a thumb (images) or an icon and an × to drop. */}
        {pends.length > 0 && !recording && (
          <Flex gap={1.5} mb={2} flexWrap="wrap">
            {pends.map((p, i) => (
              <HStack
                key={i}
                spacing={1.5}
                bg="surface.raised"
                border="1px solid"
                borderColor="surface.border"
                borderRadius="full"
                py={0.5}
                pl={1}
                pr={1}
                maxW="230px"
              >
                {p.kind === "image" ? (
                  <Box
                    boxSize="22px"
                    borderRadius="full"
                    overflow="hidden"
                    flexShrink={0}
                    style={{
                      backgroundImage: `url("${urlOf(p.markdown)}")`,
                      backgroundSize: "cover",
                      backgroundPosition: "center",
                    }}
                  />
                ) : (
                  <Icon
                    as={p.kind === "voice" ? LuMic : VscFile}
                    boxSize="13px"
                    color="ink.muted"
                    flexShrink={0}
                    ml={0.5}
                  />
                )}
                <Text fontSize="xs" color="ink.base" isTruncated>
                  {p.name}
                </Text>
                <IconButton
                  aria-label={`Remove ${p.name}`}
                  isDisabled={sending || messageLocked}
                  icon={<Icon as={VscClose} boxSize="12px" />}
                  size="xs"
                  variant="ghost"
                  color="ink.muted"
                  _hover={{ color: "state.bad" }}
                  onClick={() =>
                    setPends((prev) => prev.filter((_, j) => j !== i))
                  }
                />
              </HStack>
            ))}
          </Flex>
        )}
        {recording ? (
          /* Full-width recording bar — replaces the entire composer while
              recording so the user gets a clear, spacious countdown + stop. */
          <Flex
            align="center"
            gap={3}
            w="100%"
            bg="surface.raised"
            border="1px solid"
            borderColor="state.bad"
            borderRadius="20px"
            pl={4}
            pr={2}
            py={3}
          >
            <Box
              visibility={voicePhase === "recording" ? "visible" : "hidden"}
              boxSize="10px"
              borderRadius="full"
              bg="signal.bad"
              flexShrink={0}
              sx={{ animation: `${pulseKey} 1s infinite` }}
            />
            <Text
              fontSize="xl"
              fontWeight="bold"
              color="state.bad"
              textStyle="num"
              flexShrink={0}
            >
              {`${Math.floor(recSeconds / 60)}:${String(recSeconds % 60).padStart(2, "0")}`}
            </Text>
            <Flex align="center" gap="2px" flex={1} justify="center" aria-hidden="true"
              visibility={voicePhase === "recording" ? "visible" : "hidden"}>
              {Array.from({ length: 32 }).map((_, i) => (
                <Box
                  key={i}
                  w="3px"
                  borderRadius="full"
                  bg="signal.bad"
                  opacity={0.55}
                  h={`${6 + Math.sin(i * 0.6 + recSeconds * 3) * 6}px`}
                  transition="height 0.15s ease"
                />
              ))}
            </Flex>
            <Text fontSize="xs" color="ink.subtle" flexShrink={0}>
              {voicePhase === "asking" ? "Waiting for microphone…" :
                voicePhase === "staging" ? "Adding voice note…" : "Recording · 2 min max"}
            </Text>
            <IconButton aria-label="Discard voice note" icon={<VscClose />} size="sm" variant="ghost"
              onClick={abandonRecording} />
            <IconButton
              aria-label="Finish and attach voice note"
              title="Finish and attach voice note"
              isDisabled={voicePhase !== "recording"}
              icon={<Icon as={LuSquare} />}
              size="sm"
              borderRadius="full"
              bg="signal.bad"
              color="white"
              _hover={{ bg: "signal.bad", filter: "brightness(1.12)" }}
              onClick={toggleRecording}
            />
          </Flex>
        ) : (
          <Flex
            align="flex-end"
            bg="surface.raised"
            border="1px solid"
            borderColor="surface.border"
            _focusWithin={{ borderColor: "accent.base", boxShadow: "0 0 0 3px var(--chakra-colors-accent-glow)" }}
            borderRadius="20px"
            pl={2}
            pr="6px"
            py="4px"
            transition="border-color 0.15s"
            opacity={canSend ? 1 : 0.6}
          >
            <input
              ref={attachInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                stageFiles(Array.from(e.target.files ?? []));
                e.target.value = "";
              }}
            />
            <EmojiInput disabled={!canSend || sending || messageLocked}
              onBegin={rememberEmojiSelection}
              onDismiss={() => { emojiSelection.current = null; }}
              onPick={chooseEmoji}
            />
            <Textarea
              ref={inputRef}
              value={draft}
              aria-describedby={composerBudgetError ? `${composerBudgetId} ${composerBudgetErrorId}` : composerBudgetId}
              isInvalid={!!composerBudgetError}
              aria-autocomplete="list"
              aria-haspopup="listbox"
              aria-controls={activeIndex >= 0 ? mentionMenuId : undefined}
              aria-activedescendant={
                activeIndex >= 0 ? `${mentionMenuId}-${mentionList[activeIndex].id}` : undefined
              }
              onChange={onDraftChange}
              onSelect={(e) => {
                const { selectionStart, selectionEnd } = e.currentTarget;
                if (mention && (selectionStart !== mention.caret || selectionEnd !== mention.caret)) {
                  setMention(null);
                }
              }}
              onBlur={() => setMention(null)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              isDisabled={!canSend || sending || messageLocked}
              variant="unstyled"
              placeholder={
                editing != null
                  ? "Edit your message…"
                  : target.kind === "group"
                    ? "Message the group…"
                    : `Message ${title}…`
              }
              resize="none"
              rows={1}
              minH="26px"
              maxH="160px"
              py={2}
              flex={1}
              fontSize="sm"
            />
            {/* Teaches the send key once, then gets out of the way. */}
            {!prefs.enterToSend && composerBudget.status === "empty" && editing == null && (
              <Box flexShrink={0} mr={1}>
                <KeyHint keys={["Ctrl", "↵"]} />
              </Box>
            )}
            {target.kind === "group" && groupId != null && groupMemberCount != null && (
              <CreatePollButton
                groupId={groupId}
                disabled={!canSend || sending || editing != null}
                onDenied={() => { active.current = false; readFence.current.invalidate(); onDenied(); }}
                refreshGroup={() => { readFence.current.invalidate(); invalidateExtras(); return load(); }}
              />
            )}
            <IconButton
              aria-label="Attach file or image"
              icon={<Icon as={LuPaperclip} />}
              size="sm"
              variant="ghost"
              color="ink.muted"
              _hover={{ color: "ink.base", bg: "surface.hover" }}
              isDisabled={!!uploadStep || !canSend || sending || messageLocked || editing != null || replyUncertain}
              onClick={() => attachInput.current?.click()}
            />
            <IconButton
              aria-label="Record voice note" title="Record a voice note (up to 2 minutes)"
              icon={<Icon as={LuMic} />}
              size="sm"
              variant="ghost"
              color="ink.muted"
              _hover={{ color: "ink.base", bg: "surface.hover" }}
              isDisabled={!!uploadStep || !canSend || sending || messageLocked || editing != null || replyUncertain}
              onClick={toggleRecording}
            />
            <IconButton
              aria-label={editing != null ? "Save edit" : replyId != null ? "Send reply" : "Send message"}
              icon={<Icon as={editing != null ? VscCheck : LuSend} />}
              type="submit"
              size="sm"
              borderRadius="full"
              colorScheme="brand"
              alignSelf="flex-end"
              mb="3px"
              isLoading={sending}
              // Attachments alone are valid; assess the actual Markdown body
              // before sending rather than the visible text field in isolation.
              isDisabled={!!uploadStep || composerBudget.status !== "ready" || replyWireInvalid || !canSend || messageLocked || replyUncertain ||
                (editing != null && (!timelineIds.has(editing) || deleteLocked || clearLocked))}
            />
          </Flex>
        )}
        {!recording && (
          <Flex gap={2} align="baseline" justify="space-between" flexWrap="wrap" mt={1} px={1}>
            <Text id={composerBudgetId} fontSize="xs" color={composerBudgetError ? "state.bad" : "ink.muted"}>
              {composerBudget.bytes === null ? "Invalid Unicode · max " : `${composerBudget.bytes.toLocaleString()} / `}
              {MAX_CHAT_MESSAGE_BYTES.toLocaleString()} UTF-8 bytes{pends.length > 0 ? " (including attachment links)" : ""}
            </Text>
            {composerBudgetError && <Text id={composerBudgetErrorId} role="status" fontSize="xs" color="state.bad">{composerBudgetError}</Text>}
          </Flex>
        )}
      </Box>

      <ConfirmModal
        isOpen={confirmClear}
        title={
          target.kind === "group" ? "Clear group chat" : "Clear conversation"
        }
        body={
          target.kind === "group"
            ? "Delete every message in this group's chat? This can't be undone."
            : "Delete this whole conversation? It clears for both of you and can't be undone."
        }
        cta="Clear"
        onConfirm={clearThread}
        onClose={() => { clearDelivery.cancelConfirmation(); setConfirmClear(false); }}
      />
      <ConfirmModal
        isOpen={confirmDel != null}
        title="Delete message"
        body="Delete this message? This can't be undone."
        cta="Delete"
        onConfirm={() => confirmDel != null && doDelete(confirmDel)}
        onClose={() => setConfirmDel(null)}
      />
    </Flex>
  );
}

export default ChatView;
