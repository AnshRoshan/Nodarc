// Chakra's click-trigger Popover already closes on blur from its content
// to the outside, but treats focus returning to its trigger as internal.
// The trigger itself has no click-mode blur close. Supplement those two
// exits while keeping native tab order and normal pointer-toggle behavior.
export function shouldCloseSwitcherOnBlur(
  open: boolean,
  from: "trigger" | "content",
  to: "trigger" | "content" | "outside",
  backwardsTab: boolean,
): boolean {
  return open && (from === "trigger"
    ? to === "outside"
    : backwardsTab && to === "trigger");
}

// The switcher's own close may restore only if focus still belongs to that
// popup (or has fallen to the document). Explicit outside focus transitions
// win even if activeElement momentarily reports body during focusout.
export function shouldRestoreSwitcherFocus(
  open: boolean,
  leaving: boolean,
  active: "trigger" | "content" | "outside" | "none",
  triggerAvailable: boolean,
): boolean {
  return open && !leaving && triggerAvailable && (active === "content" || active === "none");
}
