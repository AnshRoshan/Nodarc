import assert from "node:assert/strict";
import test from "node:test";
import * as XLSX from "xlsx";

import {
  legacyFormulaFixture,
  xlsxFormulaFixture,
} from "./fixtures/formula-workbook.mjs";

let receive, reply;
globalThis.self = {
  addEventListener: (_event, cb) => {
    receive = cb;
  },
  postMessage: (value) => {
    reply = value;
  },
};
await import("../src/excelWorker.ts");
function run(input) {
  reply = undefined;
  receive({
    data: { id: 1, ...input, buf: Uint8Array.from(input.buf).buffer },
  });
  return reply;
}
const edit = { Data: [{ row: 1, col: 0, value: 7 }] };
const structure = { Data: [{ type: "insertRow", index: 0 }] };

test("XLSX cross-sheet formulas block structural writes but ordinary edited values and source formula persist", () => {
  const buf = xlsxFormulaFixture();
  assert.equal(run({ buf }).hasFormulas, true);
  const denied = run({
    cmd: "save",
    bookType: "xlsx",
    buf,
    ops: structure,
    edits: edit,
  });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /references may become stale/);
  assert.equal("buf" in denied, false);
  const allow = run({
    cmd: "save",
    bookType: "xlsx",
    buf,
    ops: { Data: [] },
    edits: edit,
  });
  assert.equal(allow.ok, true, allow.error);
  const book = XLSX.read(allow.buf);
  assert.equal(book.Sheets.Data.A2.v, 7);
  assert.equal(book.Sheets.Totals.A1.f, "SUM(Data!A2:A3)");
  assert.equal(allow.hasFormulas, true);
  assert.equal(XLSX.read(buf).Sheets.Data.A2.v, 4);
});

test("full save detects a formula outside the bounded preview", () => {
  const buf = xlsxFormulaFixture(6002);
  const preview = run({ buf });
  assert.equal(preview.ok, true);
  assert.equal(preview.hasFormulas, false);
  assert.equal(XLSX.read(buf).Sheets.Totals.A6002.f, "SUM(Data!A2:A3)");
  const denied = run({
    cmd: "save",
    bookType: "xlsx",
    buf,
    ops: structure,
    edits: {},
  });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /references may become stale/);
  assert.equal("buf" in denied, false);
});

test("real legacy XLS with a formula refuses ordinary and structural edits, preserving the original bytes", () => {
  const buf = legacyFormulaFixture();
  const source = XLSX.read(buf, { cellFormula: true });
  assert.equal(source.Sheets.Totals.A1.f, "SUM(Data!A2:A3)");
  assert.equal(run({ buf }).hasFormulas, true);
  for (const ops of [{}, structure]) {
    const r = run({ cmd: "save", bookType: "xls", buf, ops, edits: edit });
    assert.equal(r.ok, false);
    assert.match(r.error, /replace formulas with cached values/);
    assert.equal("buf" in r, false);
  }
  assert.equal(XLSX.read(buf).Sheets.Totals.A1.f, "SUM(Data!A2:A3)");
});

test("formula-free XLS remains editable and structural changes still work", () => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    book,
    XLSX.utils.aoa_to_sheet([["Amount"], [4]]),
    "Data",
  );
  const buf = XLSX.write(book, { bookType: "xls", type: "buffer" });
  assert.equal(run({ buf }).hasFormulas, false);
  const r = run({
    cmd: "save",
    bookType: "xls",
    buf,
    ops: structure,
    edits: {},
  });
  assert.equal(r.ok, true, r.error);
  assert.equal(XLSX.read(r.buf).Sheets.Data.A3.v, 4);
});

test("literal CSV fields retain their existing row/column behavior", () => {
  const buf = Buffer.from("Value\n=SUM(A1:A2)\n");
  const r = run({
    cmd: "save",
    bookType: "csv",
    buf,
    ops: { Sheet1: [{ type: "insertRow", index: 0 }] },
    edits: {},
  });
  assert.equal(r.ok, true, r.error);
  assert.match(new TextDecoder().decode(r.buf), /=SUM\(A1:A2\)/);
});

test("the source workbook container, not just its requested output suffix, prevents silent conversion", () => {
  const legacy = legacyFormulaFixture(),
    zipped = xlsxFormulaFixture();
  assert.equal(run({ buf: legacy }).container, "legacy");
  assert.equal(run({ buf: zipped }).container, "zip");
  const renamedLegacy = run({
    cmd: "save",
    bookType: "xlsx",
    buf: legacy,
    ops: {},
    edits: edit,
  });
  assert.equal(renamedLegacy.ok, false);
  assert.match(renamedLegacy.error, /legacy XLS workbooks are read-only/);
  const renamedCsv = run({
    cmd: "save",
    bookType: "csv",
    buf: zipped,
    ops: {},
    edits: edit,
  });
  assert.equal(renamedCsv.ok, false);
  assert.match(renamedCsv.error, /CSV would discard its formulas/);
  assert.equal("buf" in renamedCsv, false);
  assert.equal("buf" in renamedLegacy, false);
});
