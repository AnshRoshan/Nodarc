// Shared by the workspace chrome, default Monaco theme and install manifest.
// A named editor theme or an explicitly chosen wallpaper is independent.
export const canvasColor = { dark: "#000000", light: "#fbfbfa" } as const;

export const darkInk = {
  base: "#f5f5f5",
  muted: "#a3a3a3",
  subtle: "#949494",
} as const;

// Keep interactive surfaces distinguishable without tinting the page canvas.
export const darkSurface = {
  deep: canvasColor.dark,
  bg: canvasColor.dark,
  sunken: "#090909",
  panel: "#101010",
  panel2: "#141414",
  raised: "#191919",
  hover: "#202020",
  active: "#282828",
} as const;
