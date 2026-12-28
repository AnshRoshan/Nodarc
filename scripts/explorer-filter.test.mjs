import assert from "node:assert/strict";
import test from "node:test";

import {
  explorerOpenMatch,
  filterExplorerFiles,
  isFolderMarker,
} from "../src/explorerFilter.ts";

const file = (id, path, mime = null, workspace_id = 1) => ({
  id,
  path,
  mime,
  workspace_id,
});
const index = file(1, "Project/Decisions/index.md");
const other = file(2, "Other/index.MARKDOWN");
const board = file(3, "Project/Review.board");
const sheet = file(4, "Project/Budget.XLSX");
const data = file(5, "Project/Budget-data", "text/csv");
const folder = file(6, "Project/Empty/.keep");
const foreign = file(7, "Project/Foreign.md", null, 2);
const files = [index, other, board, sheet, data, folder, foreign];

const find = (query, type = "all") =>
  filterExplorerFiles(files, 1, query, type);

test("path search is case insensitive, constrained to the workspace and matches folders", () => {
  assert.deepEqual(find(" project/decisions/ "), [index]);
  assert.deepEqual(find("index"), [index, other]);
  assert.deepEqual(find("Project"), [index, board, sheet, data, folder]);
  assert.deepEqual(find(".keep"), []);
  assert.equal(isFolderMarker(folder.path), true);
  assert.deepEqual(find("foreign"), []);
});

test("kind filters combine with a path search without returning folder markers", () => {
  assert.deepEqual(find("", "pages"), [index, other]);
  assert.deepEqual(find("project", "pages"), [index]);
  assert.deepEqual(find("", "boards"), [board]);
  assert.deepEqual(find("budget", "sheets"), [sheet, data]);
  assert.deepEqual(find("empty", "pages"), []);
});

test("keyboard open accepts a single match or a unique full path, not an arbitrary fuzzy result", () => {
  assert.equal(explorerOpenMatch([board], ""), board);
  assert.equal(explorerOpenMatch([index, other], "INDEX"), undefined);
  assert.equal(
    explorerOpenMatch([index, other], "project/decisions/index.md"),
    index,
  );
  assert.equal(explorerOpenMatch([], "nothing"), undefined);
  assert.equal(explorerOpenMatch([folder], "Project/Empty"), undefined);
  assert.equal(
    explorerOpenMatch(
      [index, { ...index, path: index.path.toUpperCase() }],
      index.path,
    ),
    undefined,
  );
});
