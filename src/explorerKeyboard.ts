type RowKey = "ArrowUp" | "ArrowDown" | "Home" | "End";

export function isExplorerNavigationKey(key: string): key is RowKey {
  return key === "ArrowUp" || key === "ArrowDown" || key === "Home" || key === "End";
}

// Only the currently rendered rows participate; never open or select on focus.
export function explorerNavigationIndex(key: RowKey, current: number, count: number): number | null {
  if (current < 0 || current >= count) return null;
  switch (key) {
    case "Home": return 0;
    case "End": return count - 1;
    case "ArrowUp": return Math.max(0, current - 1);
    case "ArrowDown": return Math.min(count - 1, current + 1);
  }
}
