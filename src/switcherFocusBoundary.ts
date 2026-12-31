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
