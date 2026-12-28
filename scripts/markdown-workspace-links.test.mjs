import assert from "node:assert/strict";
import test from "node:test";
import { workspaceLinkTarget } from "../src/workspaceLinkTarget.ts";

const source = { workspace_id: 4, path: "notes/index.md" };
const file = { workspace_id: 4, path: "boards/design board.board", id: 7 };
const note = { ...source, path: "notes/guide.md", id: 8 };
const foreign = { ...file, workspace_id: 9, id: 20 };
const result = (url, files = [foreign, file, note]) =>
  workspaceLinkTarget(url, source, files);

test("page links resolve within the workspace without querying a server", () => {
  assert.deepEqual(result("./guide.md"), { file: note, suffix: "" });
  assert.deepEqual(result("../boards/design%20board.board"), { file, suffix: "" });
  assert.deepEqual(result("/boards/design%20board.board?raw#v"), { file, suffix: "?raw#v" });
  assert.equal(result("/boards/design%20board.board", [foreign]), undefined);
});

test("external, unknown, hidden-folder and above-root targets are not opened", () => {
  const keep = { ...note, path: "notes/.keep" };
  for (const path of [
    "//example.invalid/p", "https://example.invalid/p", "mailto:demo@example.invalid",
    "#heading", "?v=2", "missing.md", ".keep", "../%2E%2E/boards/design%20board.board",
    "%2f%2fexample.invalid", "%zz", "notes%5Cguide.md", "./guide.md/", "%00",
  ]) {
    assert.equal(result(path, [foreign, file, note, keep]), undefined, path);
  }
});
