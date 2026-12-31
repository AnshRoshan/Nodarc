export const MESSAGE_MENU_INSET = 4;

export type MessageMenuRoom = {
  width: number;
  height: number;
  usable: boolean;
};

/** Keep the popup inside its scrollable conversation pane (not the entire
 * browser viewport). The narrowest usable menu fits the full reaction row
 * and at least one action row, including the 8px border/padding. */
export function measureMessageMenuRoom(width: number, height: number, coarse: boolean): MessageMenuRoom {
  const available = (value: number) => Number.isFinite(value)
    ? Math.max(0, Math.floor(value) - 2 * MESSAGE_MENU_INSET) : 0;
  const preferredWidth = coarse ? 272 : 216;
  const boundedWidth = Math.min(preferredWidth, available(width));
  const boundedHeight = Math.min(coarse ? 352 : 276, available(height));
  return { width: boundedWidth, height: boundedHeight,
    usable: boundedWidth === preferredWidth && boundedHeight >= (coarse ? 52 : 42) };
}
