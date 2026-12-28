import { Box, HStack, Icon, Portal, Text } from "@chakra-ui/react";
import { ElementType, KeyboardEvent as ReactKeyboardEvent, useEffect, useLayoutEffect, useRef } from "react";

export type MenuAction = {
  label: string;
  icon?: ElementType;
  onClick: () => void;
  danger?: boolean;
  divider?: boolean; // draw a separator above this item
};

export type MenuState = {
  x: number;
  y: number;
  actions: MenuAction[];
  /** Only an explicit keyboard opening supplies a return focus target. */
  keyboardTrigger?: HTMLElement;
} | null;

const MENU_W = 200;
const ITEM_H = 28;
const ITEMS = 'button[role="menuitem"]';

function restoreTrigger(trigger: HTMLElement | undefined) {
  if (trigger?.isConnected && trigger.getClientRects().length &&
      !trigger.closest('[inert], [aria-hidden="true"]')) {
    trigger.focus({ preventScroll: true });
  }
}

// A portal-mounted surface: initial focus runs after its real DOM is present.
function MenuSurface({ state, onClose }: { state: NonNullable<MenuState>; onClose: () => void }) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (state.keyboardTrigger) {
      menu.current?.querySelector<HTMLButtonElement>(ITEMS)?.focus({ preventScroll: true });
    }
  }, [state]);

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        restoreTrigger(state.keyboardTrigger);
        onClose();
      }
    };
    const scroll = (event: Event) => {
      // Allow the menu itself to scroll (including when an arrow key focuses
      // an offscreen action), but close when its original page moves.
      if (!(event.target instanceof Node) || !menu.current?.contains(event.target)) {
        onClose();
      }
    };
    window.addEventListener("mousedown", onClose);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("mousedown", onClose);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("keydown", escape);
    };
  }, [state, onClose]);

  function onKeyDown(event: ReactKeyboardEvent) {
    // Portal events still bubble through React to the spreadsheet/workbench.
    // Do not turn a menu's Enter, Space or navigation into an editor shortcut.
    event.stopPropagation();
    if (event.defaultPrevented || event.nativeEvent.isComposing ||
        event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      restoreTrigger(state.keyboardTrigger);
      onClose();
      return;
    }
    if (event.key === "Tab") {
      // Return to the row before the native Tab navigation continues.
      // Pointer-opened menus have no saved keyboard return target.
      restoreTrigger(state.keyboardTrigger);
      onClose();
      return;
    }
    const items = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>(ITEMS) ?? []);
    const index = items.findIndex(item => item === document.activeElement);
    if (index < 0) return;
    const next = event.key === "ArrowDown" ? (index + 1) % items.length
      : event.key === "ArrowUp" ? (index + items.length - 1) % items.length
      : event.key === "Home" ? 0
      : event.key === "End" ? items.length - 1
      : null;
    if (next !== null) {
      event.preventDefault();
      items[next].focus();
    }
  }

  function activate(action: MenuAction) {
    action.onClick();
    onClose();
    // Some actions open a different surface or inline input. Never steal
    // focus from that surface; only recover a detached menu's lost focus.
    if (state.keyboardTrigger) {
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) {
          restoreTrigger(state.keyboardTrigger);
        }
      });
    }
  }

  const width = Math.min(MENU_W, Math.max(1, window.innerWidth - 8));
  const height = state.actions.length * ITEM_H + state.actions.filter(a => a.divider).length * 9 + 12;
  const x = Math.max(4, Math.min(state.x, window.innerWidth - width - 4));
  const y = Math.max(4, Math.min(state.y, window.innerHeight - height - 4));

  return (
    <Box
      ref={menu}
      role="menu"
      aria-label="Context actions"
      position="fixed"
      left={`${x}px`}
      top={`${y}px`}
      zIndex={2000}
      w={`${width}px`}
      maxH={`${Math.max(1, window.innerHeight - y - 4)}px`}
      overflowY="auto"
      overflowX="hidden"
      className="cx-pop"
      bg="surface.glass"
      backdropFilter="blur(16px) saturate(1.4)"
      border="1px solid"
      borderColor="surface.border"
      borderRadius="lg"
      boxShadow="pop"
      py="5px"
      fontSize="13px"
      // Stop our own mousedown from bubbling to the window closer.
      onMouseDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={onKeyDown}
      onBlur={(event) => {
        if (state.keyboardTrigger &&
            (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))) {
          onClose();
        }
      }}
    >
      {state.actions.map((a, i) => (
        <Box key={i} role="none">
          {a.divider && <Box role="separator" h="1px" bg="surface.border" mx="8px" my="4px" />}
          <HStack
            as="button"
            type="button"
            role="menuitem"
            tabIndex={-1}
            h={`${ITEM_H}px`}
            w="calc(100% - 8px)"
            px="12px"
            spacing="9px"
            cursor="pointer"
            textAlign="left"
            color={a.danger ? "state.bad" : "ink.base"}
            borderRadius="md"
            mx="4px"
            transition="background 0.12s var(--cx-ease-soft), color 0.12s var(--cx-ease-soft)"
            _hover={{ bg: a.danger ? "state.badTint" : "surface.hover" }}
            _focusVisible={{
              bg: a.danger ? "state.badTint" : "surface.hover",
              outline: "2px solid",
              outlineColor: "brand.400",
              outlineOffset: "-2px",
            }}
            onClick={() => activate(a)}
          >
            {a.icon && (
              <Icon
                aria-hidden="true"
                as={a.icon}
                fontSize="16px"
                flexShrink={0}
                color={a.danger ? "state.bad" : "ink.muted"}
              />
            )}
            <Text as="span" lineHeight="1" fontWeight={500}>
              {a.label}
            </Text>
          </HStack>
        </Box>
      ))}
    </Box>
  );
}

// A VS Code-style context menu shared by the file and spreadsheet surfaces.
function ContextMenu({ state, onClose }: { state: MenuState; onClose: () => void }) {
  if (!state) return null;
  return <Portal><MenuSurface state={state} onClose={onClose} /></Portal>;
}

export default ContextMenu;
