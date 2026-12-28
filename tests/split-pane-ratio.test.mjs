import assert from "node:assert/strict";
import test from "node:test";
import { clampSplitRatio, splitRatioAfterKey } from "../src/splitPaneRatio.ts";

test("keyboard uses the same range as pointer drag and moves in five-point steps", () => {
  assert.equal(splitRatioAfterKey(0.5, "ArrowLeft"), 0.45);
  assert.equal(splitRatioAfterKey(0.5, "ArrowRight"), 0.55);
  for (const ratio of [0.4, 0.57, 0.65]) {
    assert.ok(Math.abs(splitRatioAfterKey(ratio, "ArrowRight") - (ratio + 0.05)) < 1e-9);
    assert.ok(Math.abs(splitRatioAfterKey(ratio, "ArrowLeft") - (ratio - 0.05)) < 1e-9);
  }
  assert.equal(splitRatioAfterKey(0.21, "ArrowLeft"), clampSplitRatio(-1));
  assert.equal(splitRatioAfterKey(0.79, "ArrowRight"), clampSplitRatio(2));
  assert.equal(splitRatioAfterKey(0.5, "Home"), 0.2);
  assert.equal(splitRatioAfterKey(0.5, "End"), 0.8);
});

test("no other key is consumed by split resizing", () => {
  for (const key of ["Tab", "Enter", " ", "ArrowUp", "ArrowDown", "Escape", "z"]) {
    assert.equal(splitRatioAfterKey(0.5, key), null);
  }
});
