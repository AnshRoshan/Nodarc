// One range for both keyboard and pointer resizing of the split editor.
export const MIN_SPLIT_RATIO = 0.2;
export const MAX_SPLIT_RATIO = 0.8;
const KEY_STEP = 0.05;

export function clampSplitRatio(ratio: number) {
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio));
}

export function splitRatioAfterKey(ratio: number, key: string): number | null {
  switch (key) {
    case "ArrowLeft": return clampSplitRatio(ratio - KEY_STEP);
    case "ArrowRight": return clampSplitRatio(ratio + KEY_STEP);
    case "Home": return MIN_SPLIT_RATIO;
    case "End": return MAX_SPLIT_RATIO;
    default: return null;
  }
}
