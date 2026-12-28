import test from "node:test";
import assert from "node:assert/strict";
import { clipboardField, parseGridPaste } from "../src/spreadsheetClipboard.ts";

test("copy then paste is lossless for multiline values, tabs, quotes and empty rows", () => {
  const original = [['before'], [''], ['has\ttab', 'has\r\nnewline', 'has\rlone CR', '"quoted"'], ['']];
  const text = original.map(r => r.map(clipboardField).join("\t")).join("\n");
  assert.deepEqual(parseGridPaste(text), original);
});

test("external LF, CRLF, and CR delimiters retain blank rows and edge cells", () => {
  for (const sep of ["\n", "\r\n", "\r"]) {
    assert.deepEqual(parseGridPaste('A'+sep+sep+'\tB\t'+sep), [["A"],[""],["","B",""]]);
  }
  assert.deepEqual(parseGridPaste(""), []);
  assert.deepEqual(parseGridPaste("\t"), [["",""]]);
  assert.deepEqual(parseGridPaste('1" bolt\t=SUM(A1:A2)'), [['1" bolt', '=SUM(A1:A2)']]);
});

test("reject malformed or excessive payloads before applying any cells", () => {
  assert.throws(() => parseGridPaste('ok\n"unterminated'), /unclosed/);
  assert.throws(() => parseGridPaste('"cell"x'), /unexpected/);
  assert.throws(() => parseGridPaste("a".repeat(2*1024*1024+1)), /too large/);
  assert.throws(() => parseGridPaste("\t".repeat(499) + "\n".repeat(102)), /50,000/);
  assert.equal(parseGridPaste("\t".repeat(49_999))[0].length, 50_000);
  assert.throws(() => parseGridPaste("\t".repeat(50_000)), /50,000/);
});
