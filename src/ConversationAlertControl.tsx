import {
  Box,
  Flex,
  IconButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Text,
} from "@chakra-ui/react";
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { VscBell, VscBellDot, VscBellSlash } from "react-icons/vsc";
import type { ConversationAlertMode } from "./conversationAlertMutes";

const labels: Record<ConversationAlertMode, string> = {
  default: "General settings",
  mentions: "Mentions only",
  muted: "Muted",
};

// Reuse the single existing bell slot. These controls only affect transient
// alerts during the current visit and never turn on another delivery channel.
export default function ConversationAlertControl({ mode, disabled, onChange }: {
  mode: ConversationAlertMode;
  disabled: boolean;
  onChange: (mode: ConversationAlertMode) => void;
}) {
  const label = `Conversation alerts for this visit: ${labels[mode]}`;
  const radioName = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const selectedRadio = useRef<HTMLInputElement>(null);
  const backwardsTab = useRef(false);
  const [open, setOpen] = useState(false);
  const visible = open && !disabled;

  useLayoutEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  function escapeToTrigger(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    backwardsTab.current = false;
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  return (
    <Box flexShrink={0} onBlur={event => {
      // Keep native Tab order. Never force focus back when it has moved to
      // a different control, and do not leave an orphaned open popup.
      if (open && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }}>
      <Popover isLazy placement="bottom-end" strategy="fixed"
        isOpen={visible} onOpen={() => { if (!disabled) setOpen(true); }}
        onClose={() => { backwardsTab.current = false; setOpen(false); }}
        initialFocusRef={selectedRadio} returnFocusOnClose={false} closeOnEsc={false}
      >
        <PopoverTrigger>
          <IconButton ref={trigger} aria-label={label} title={label}
            icon={mode === "muted" ? <VscBellSlash /> : mode === "mentions" ? <VscBellDot /> : <VscBell />}
            size="sm" variant="ghost" color="ink.muted" isDisabled={disabled}
            onKeyDown={event => { if (open) escapeToTrigger(event); }}
          />
        </PopoverTrigger>
        {/* No portal or focus trap: the checked radio is a native tab stop
            between the bell and the next header control. */}
        <PopoverContent aria-label="Conversation alert mode"
          // The motion section can outlive its lazy children. Do not rely
          // on an opacity/visibility animation completing to hide the real
          // closed panel or remove its remaining native tab stops.
          style={visible ? undefined : { display: "none" }}
          aria-hidden={!visible ? true : undefined}
          w="min(230px, calc(100vw - 16px))" p={3}
          onKeyDown={event => {
            if (event.key === "Tab") backwardsTab.current = event.shiftKey;
            escapeToTrigger(event);
          }}
          onBlur={event => {
            // Shift+Tab moves naturally back to the bell. Close there too,
            // without intercepting the key or moving focus a second time.
            if (backwardsTab.current && event.relatedTarget === trigger.current) setOpen(false);
            backwardsTab.current = false;
          }}
        >
          <Box as="fieldset" border={0} p={0} m={0} minW={0}>
            <Text as="legend" fontSize="sm" fontWeight={600} mb={1}>Alerts for this visit</Text>
            {(["default", "mentions", "muted"] as const).map(value => (
              <Flex as="label" key={value} align="center" gap={2} px={1}
                borderRadius="md" minH={{ base: "40px", md: "32px" }}
                cursor={disabled ? "default" : "pointer"}
                _hover={{ bg: "surface.hover" }} _focusWithin={{ bg: "surface.hover" }}>
                <input type="radio" name={radioName} value={value}
                  ref={mode === value ? selectedRadio : undefined}
                  checked={mode === value} disabled={!visible}
                  style={{ accentColor: "var(--chakra-colors-brand-400)" }}
                  onChange={() => { if (visible) onChange(value); }}
                />
                <Text fontSize="sm">{labels[value]}</Text>
              </Flex>
            ))}
          </Box>
          <Text pt={2} fontSize="xs" color="ink.subtle">
            Until you leave this organization or reload. General settings still apply. Unread counts stay.
          </Text>
        </PopoverContent>
      </Popover>
    </Box>
  );
}
