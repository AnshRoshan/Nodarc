import assert from "node:assert/strict";
import test from "node:test";
import * as XLSX from "xlsx";

// Exercise the same parse/serialize worker protocol as the grid, using real
// SheetJS data (not mocked cell patches or snapshots of the source).
let receive;
let reply;
globalThis.self = {
  addEventListener(event, fn) {
    assert.equal(event, "message");
    receive = fn;
  },
  postMessage(message) { reply = message; },
};
await import("../src/excelWorker.ts");

function run(input) {
  reply = undefined;
  receive({ data: { id: 1, ...input } });
  assert.equal(reply?.ok, true, reply?.error);
  return reply;
}

function makeBook(bookType = "xlsx") {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["first", "second"], [1, 2]]), "Sheet1");
  if (bookType !== "csv")
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["untouched"]]), "Notes");
  return XLSX.write(book, { bookType, type: "array" });
}

for (const bookType of ["csv", "xlsx", "xls"]) {
  test(`two successive ${bookType} saves preserve prior values and refresh the grid baseline`, () => {
    const initial = makeBook(bookType);
    const apply = (buf, cells, ops = []) => run({
      cmd: "save", bookType, buf,
      edits: { Sheet1: cells }, ops: { Sheet1: ops },
    });
    const one = apply(initial, [{ row: 1, col: 0, value: 17 }]);
    assert.equal(one.sheets[0].data[1][0], "17");
    const two = apply(one.buf, [{ row: 1, col: 1, value: "new row" }], [{ type: "insertRow", index: 1 }]);
    const reopened = run({ buf: two.buf });
    assert.deepEqual(two.sheets, reopened.sheets);
    assert.equal(reopened.sheets[0].data[1][1], "new row");
    assert.equal(reopened.sheets[0].data[2][0], "17");
    if (bookType !== "csv")
      assert.equal(reopened.sheets[1].data[0][0], "untouched");
  });
}

test("a save returns a bounded display preview without truncating persisted cells", () => {
  const book = XLSX.utils.book_new();
  const ws = { A1: { t: "s", v: "start" }, A6010: { t: "s", v: "beyond preview" }, "!ref": "A1:A6010" };
  XLSX.utils.book_append_sheet(book, ws, "Sheet1");
  const saved = run({
    cmd: "save", bookType: "xlsx", buf: XLSX.write(book, { bookType: "xlsx", type: "array" }),
    edits: { Sheet1: [{ row: 0, col: 0, value: "saved" }] }, ops: {},
  });
  assert.equal(saved.sheets[0].data.length, 5000);
  assert.equal(saved.sheets[0].truncated, true);
  assert.equal(saved.sheets[0].totalRows, 6010);
  assert.equal(XLSX.read(saved.buf).Sheets.Sheet1.A6010.v, "beyond preview");
});

test("macro-enabled input stays previewable; a save cannot erase the VBA part, even when named XLSX", () => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["Budget"]]), "Sheet1");
  // Opaque, inert marker bytes, not executable VBA.
  book.vbaraw = new Uint8Array([1, 2, 3, 4]);
  const buf = XLSX.write(book, { bookType: "xlsm", type: "array" });
  const preview = run({ buf });
  assert.equal(preview.hasMacros, true);
  assert.equal(preview.sheets[0].data[0][0], "Budget");
  assert.equal("vbaraw" in preview, false);
  reply = undefined;
  receive({ data: {
    id: 2, cmd: "save", bookType: "xlsx", buf,
    edits: { Sheet1: [{ row: 0, col: 0, value: "changed" }] }, ops: {},
  } });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /macro-enabled workbooks are read-only/i);
  assert.equal("buf" in reply, false);
  assert.deepEqual(Array.from(XLSX.read(buf, { bookVBA: true }).vbaraw), [1, 2, 3, 4]);
  assert.equal(run({ buf: makeBook() }).hasMacros, false);
});
