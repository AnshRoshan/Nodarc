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

/** Match the explicit Popper gutter. The popup occupies just one side of
 * its own anchor, never the anchor's hit target. */
export const MESSAGE_MENU_GUTTER = 8;
export type MessageMenuRect = {left:number;right:number;top:number;bottom:number};
export type AnchoredMessageMenuRoom = MessageMenuRoom & {side:"top"|"bottom"};
const validRect = (rect:MessageMenuRect) => [rect.left,rect.right,rect.top,rect.bottom].every(Number.isFinite) &&
  rect.right>rect.left && rect.bottom>rect.top;

/** Measure the actual visible pane and the chosen anchor side, including
 * the same inset and gutter as Popper. Preserve the compact width and
 * height caps; an undersized side scrolls internally, never through the
 * anchor or another conversation surface. */
export function measureAnchoredMessageMenuRoom(pane:MessageMenuRect,anchor:MessageMenuRect,viewport:MessageMenuRect,coarse:boolean):AnchoredMessageMenuRoom {
  if(!validRect(pane)||!validRect(anchor)||!validRect(viewport))return {width:0,height:0,usable:false,side:"top"};
  const left=Math.max(pane.left,viewport.left), right=Math.min(pane.right,viewport.right);
  const top=Math.max(pane.top,viewport.top), bottom=Math.min(pane.bottom,viewport.bottom);
  const room=measureMessageMenuRoom(Math.max(0,right-left),Math.max(0,bottom-top),coarse);
  const available=(distance:number)=>Math.max(0,Math.floor(distance-MESSAGE_MENU_INSET-MESSAGE_MENU_GUTTER));
  const above=available(anchor.top-top),below=available(bottom-anchor.bottom);
  const cap=coarse?352:276;
  // Keep the familiar above-message placement when it can fit the full cap;
  // otherwise use the full-cap or larger available side.
  const side=above>=cap||above>=below?"top":"bottom";
  const height=Math.min(cap,side==="top"?above:below);
  const x=(anchor.left+anchor.right)/2,y=(anchor.top+anchor.bottom)/2;
  const visible=x>=left&&x<right&&y>=top&&y<bottom;
  return {width:room.width,height,usable:room.usable&&visible&&height>=(coarse?52:42),side};
}
