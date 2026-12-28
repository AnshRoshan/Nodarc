import assert from "node:assert/strict";
import test from "node:test";
import * as XLSX from "xlsx";

let receive, reply;
globalThis.self = {
  addEventListener: (_event, fn) => {
    receive = fn;
  },
  postMessage: (message) => {
    reply = message;
  },
};
await import("../src/excelWorker.ts");

function fixture(bookType, address = "B2:D4") {
  const book = XLSX.utils.book_new();
  const range = XLSX.utils.decode_range(address);
  const ws = { A1: { t: "s", v: "First" }, H7: { t: "s", v: "Guard" } };
  ws[XLSX.utils.encode_cell(range.s)] = { t: "s", v: "Merged heading" };
  ws["!merges"] = [range];
  ws["!ref"] = XLSX.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: Math.max(6, range.e.r), c: Math.max(7, range.e.c) },
  });
  XLSX.utils.book_append_sheet(book, ws, "Layout");
  const other = XLSX.utils.aoa_to_sheet([["Another sheet"], ["Guard", "OK"]]);
  other["!merges"] = [XLSX.utils.decode_range("A1:B1")];
  XLSX.utils.book_append_sheet(book, other, "Other");
  return XLSX.write(book, { type: "array", bookType });
}
function save(buf, bookType, ops) {
  reply = undefined;
  receive({
    data: {
      id: 1,
      cmd: "save",
      buf,
      bookType,
      edits: {},
      ops: { Layout: ops },
    },
  });
  return reply;
}
const ranges = (ws) => (ws["!merges"] ?? []).map(XLSX.utils.encode_range);

for (const bookType of ["xls", "xlsx"]) {
  test(`${bookType}: row/column shifts, expansions and shrinks survive save and reopen`, () => {
    const buf = fixture(bookType);
    const cases = [
      [[], "B2:D4"],
      [[{ type: "insertRow", index: 0 }], "B3:D5"],
      [[{ type: "insertRow", index: 1 }], "B3:D5"],
      [[{ type: "insertRow", index: 2 }], "B2:D5"],
      [[{ type: "insertRow", index: 4 }], "B2:D4"],
      [[{ type: "deleteRow", index: 0 }], "B1:D3"],
      [[{ type: "deleteRow", index: 3 }], "B2:D3"],
      [[{ type: "insertCol", index: 2 }], "B2:E4"],
      [[{ type: "deleteCol", index: 0 }], "A2:C4"],
      [[{ type: "deleteCol", index: 3 }], "B2:C4"],
      [
        [
          { type: "insertRow", index: 0 },
          { type: "insertCol", index: 0 },
          { type: "deleteRow", index: 4 },
        ],
        "C3:E4",
      ],
    ];
    for (const [ops, expected] of cases) {
      const r = save(buf, bookType, ops);
      assert.equal(r.ok, true, r.error);
      const book = XLSX.read(r.buf);
      assert.deepEqual(ranges(book.Sheets.Layout), [expected]);
      const anchor = XLSX.utils.encode_cell(
        XLSX.utils.decode_range(expected).s,
      );
      assert.equal(book.Sheets.Layout[anchor]?.v, "Merged heading");
      assert.deepEqual(ranges(book.Sheets.Other), ["A1:B1"]);
      assert.equal(book.Sheets.Other.A1.v, "Another sheet");
    }
  });
  test(`${bookType}: shifted date and formatted numeric cells retain original values and display formats`, () => {
    const book = XLSX.utils.book_new();
    const ws = {
      A1: { t: "s", v: "Title" },
      A2: { t: "n", v: 46379, z: "yyyy-mm-dd" },
      B2: { t: "n", v: 123.4, z: "0.00" },
      "!ref": "A1:B2",
      "!merges": [XLSX.utils.decode_range("A1:B1")],
    };
    XLSX.utils.book_append_sheet(book, ws, "Layout");
    const buf = XLSX.write(book, { bookType, type: "array" });
    for (const ops of [[], [{ type: "insertRow", index: 0 }]]) {
      const r = save(buf, bookType, ops);
      assert.equal(r.ok, true, r.error);
      const row = ops.length ? 3 : 2;
      // Compare physical Excel serials as well as the reader's rendered
      // date. Do not depend on the locale/timezone of the Node process.
      const output = XLSX.read(r.buf, { cellDates: false, cellNF: true }).Sheets
        .Layout;
      const input = XLSX.read(buf, { cellDates: false, cellNF: true }).Sheets
        .Layout;
      for (const col of ["A", "B"]) {
        const got = output[col + row],
          want = input[col + "2"];
        assert.deepEqual(
          [got.t, got.v, got.z, got.w],
          [want.t, want.v, want.z, want.w],
        );
      }
      const dates = XLSX.read(r.buf, { cellDates: true }).Sheets.Layout;
      assert.equal(dates["A" + row].t, "d");
      assert.equal(dates["A" + row].w, "2026-12-23");
      assert.deepEqual(ranges(output), [ops.length ? "A2:B2" : "A1:B1"]);
    }
  });
  test(`${bookType}: offset sheet keeps its moved merge anchor and final ordinary cell`, () => {
    const book = XLSX.utils.book_new();
    const ws = {
      B3: { t: "s", v: "Offset title" },
      D7: { t: "s", v: "Last value" },
      "!ref": "B3:D7",
      "!merges": [XLSX.utils.decode_range("B3:C3")],
    };
    XLSX.utils.book_append_sheet(book, ws, "Layout");
    const buf = XLSX.write(book, { type: "array", bookType });
    const r = save(buf, bookType, [
      { type: "deleteRow", index: 0 },
      { type: "deleteCol", index: 0 },
      { type: "deleteRow", index: 20 },
    ]);
    assert.equal(r.ok, true, r.error);
    const out = XLSX.read(r.buf).Sheets.Layout;
    assert.deepEqual(ranges(out), ["A2:B2"]);
    assert.equal(out.A2.v, "Offset title");
    assert.equal(out.C6.v, "Last value");
  });
  test(`${bookType}: removing the whole merge or reducing it to one cell leaves no phantom merge`, () => {
    for (const [address, op, survivingAnchor] of [
      ["A1:B1", { type: "deleteRow", index: 0 }, null],
      ["B2:B4", { type: "deleteCol", index: 1 }, null],
      ["A1:B1", { type: "deleteCol", index: 1 }, "A1"],
      ["A1:A2", { type: "deleteRow", index: 1 }, "A1"],
    ]) {
      const r = save(fixture(bookType, address), bookType, [op]);
      assert.equal(r.ok, true, r.error);
      const ws = XLSX.read(r.buf).Sheets.Layout;
      assert.deepEqual(ranges(ws), []);
      if (survivingAnchor)
        assert.equal(ws[survivingAnchor]?.v, "Merged heading");
    }
  });
  test(`${bookType}: cannot emit a workbook after removing an anchor of a surviving merge`, () => {
    for (const type of ["deleteRow", "deleteCol"]) {
      const buf = fixture(bookType),
        r = save(buf, bookType, [{ type, index: 1 }]);
      assert.equal(r.ok, false);
      assert.match(r.error, /leading row or column of a surviving merged cell/);
      assert.equal("buf" in r, false);
      assert.deepEqual(ranges(XLSX.read(buf).Sheets.Layout), ["B2:D4"]);
    }
  });
  test(`${bookType}: reject a shifted merge beyond the format's last column`, () => {
    const edge = bookType === "xls" ? "IU1:IV1" : "XFC1:XFD1";
    const buf = fixture(bookType, edge);
    const r = save(buf, bookType, [{ type: "insertCol", index: 0 }]);
    assert.equal(r.ok, false);
    assert.match(r.error, /outside the workbook's supported rows or columns/);
    assert.equal("buf" in r, false);
    assert.deepEqual(ranges(XLSX.read(buf).Sheets.Layout), [edge]);
  });
}
