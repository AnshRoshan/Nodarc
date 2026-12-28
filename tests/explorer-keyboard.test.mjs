import { strict as assert } from "node:assert";
import test from "node:test";
import { explorerNavigationIndex as next, isExplorerNavigationKey as handles } from "../src/explorerKeyboard.ts";

test("only plain traversal keys belong to the explorer handler", () => {
  for (const key of ["ArrowUp", "ArrowDown", "Home", "End"]) assert.ok(handles(key));
  for (const key of ["Enter", " ", "Escape", "Tab", "Delete", "a"]) assert.equal(handles(key), false);
});

test("row navigation clamps at both edges and ignores absent rows", () => {
  assert.equal(next("ArrowDown", 1, 4), 2);
  assert.equal(next("ArrowUp", 2, 4), 1);
  assert.equal(next("ArrowUp", 0, 4), 0);
  assert.equal(next("ArrowDown", 3, 4), 3);
  assert.equal(next("Home", 2, 4), 0);
  assert.equal(next("End", 0, 4), 3);
  assert.equal(next("Home", -1, 4), null);
  assert.equal(next("End", 4, 4), null);
  assert.equal(next("ArrowDown", 0, 0), null);
});
