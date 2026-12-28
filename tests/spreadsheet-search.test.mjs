import test from "node:test";
import assert from "node:assert/strict";
import { matchingPreviewRows } from "../src/spreadsheetSearch.ts";

test("filter uses displayed edits, clears, and absolute offset coordinates", () => {
  const data = [["Title","Value"],["old","keep"],["clear me",false],["keep",0]];
  const edits = {"5:2":"New Value","6:2":""}; // C6, C7 in an offset C5:D8 sheet
  const filter = q => matchingPreviewRows(data,4,2,2,edits,q);
  assert.deepEqual(filter("  NEW val  "),[1]);
  assert.deepEqual(filter("old"),[]);
  assert.deepEqual(filter("clear me"),[]);
  assert.deepEqual(filter("keep"),[1,3]);
  assert.deepEqual(filter("false"),[2]);
  assert.deepEqual(filter("0"),[3]);
  assert.deepEqual(filter(" "),[0,1,2,3]);
  assert.deepEqual(data,[["Title","Value"],["old","keep"],["clear me",false],["keep",0]]);
  assert.deepEqual(edits,{"5:2":"New Value","6:2":""});
});

test("matches an edited visible blank but not a different row or a hidden column", () => {
  const data = [["a"],["b","c","outside column"]];
  const edits = {"10:8":"new visible","9:6":"outside","12:6":"outside","11:9":"outside","10:5":"outside"};
  const filter = q=>matchingPreviewRows(data,10,6,3,edits,q);
  assert.deepEqual(filter("new visible"),[0]);
  assert.deepEqual(filter("outside"),[1]); // original value of visible column I
  assert.deepEqual(matchingPreviewRows(data,10,6,2,edits,"outside"),[]);
});

test("a match beyond the first grid page keeps its original row", () => {
  const data = Array.from({length:120}, () => ["old"]);
  assert.deepEqual(matchingPreviewRows(data,7,4,1,{"117:4":"needle"},"NEEDLE"),[110]);
});
