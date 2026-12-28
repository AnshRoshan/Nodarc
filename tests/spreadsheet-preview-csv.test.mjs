import test from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";

import { previewCsvRange, serializePreviewCsv } from "../src/spreadsheetPreviewCsv.ts";

let receive, reply;
globalThis.self = {
  addEventListener(event, fn) {
    assert.equal(event, "message");
    receive = fn;
  },
  postMessage(message) { reply = message; },
};
await import("../src/excelWorker.ts");

function parse(data) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, data, "Data");
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["Other sheet"]]), "Other");
  receive({ data: { id: 1, buf: XLSX.write(book, { bookType: "xlsx", type: "array" }) } });
  assert.equal(reply.ok, true, reply.error);
  return reply.sheets[0];
}

test("real workbook preview preserves absolute offsets, unsaved replacements and cleared values", () => {
  const sheet = parse({
    C5: { t: "s", v: "old" }, D5: { t: "s", v: 'quote,"here"' },
    C6: { t: "s", v: "clear" }, D6: { t: "n", v: 0 },
    C7: { t: "b", v: false }, D7: { t: "s", v: "last" },
    "!ref": "C5:D7",
  });
  const edits = { "4:2": "local", "5:2": "", "6:3": "line\r\nbreak" };
  const before = structuredClone(sheet);
  const out = serializePreviewCsv(sheet, edits);
  assert.deepEqual(out, {
    rows: 3, columns: 2, range: "C5:D7", partial: false, omittedEdits: 0,
    csv: '\uFEFFlocal,"quote,""here"""\r\n,0\r\nFALSE,"line\r\nbreak"',
  });
  assert.deepEqual(sheet, before);
  assert.deepEqual(edits, { "4:2": "local", "5:2": "", "6:3": "line\r\nbreak" });
});

test("after structural shifts, only remapped cells in the known rectangle are exported", () => {
  // Current preview after a row/column operation, with remapped absolute edits.
  const sheet = { startRow: 10, startColumn: 25, totalRows: 1000, totalColumns: 4, truncated: true,
    data: [[null,"retained"],["next",null],[null,null]] };
  const edits = { "10:25": "new, row", "11:26": "only\rcarriage", "13:25": "outside row",
    "10:27": "unloaded column" };
  assert.deepEqual(serializePreviewCsv(sheet, edits), {
    rows: 3, columns: 2, range: "Z11:AA13", partial: true, omittedEdits: 2,
    csv: '\uFEFF"new, row",retained\r\nnext,"only\rcarriage"\r\n,',
  });
});

test("worker row truncation is reported and outside-range edits cannot silently expand it", () => {
  const sheet = parse({ A1:{t:"s",v:"start"}, A6010:{t:"s",v:"not loaded"}, "!ref":"A1:A6010" });
  const out = serializePreviewCsv(sheet, { "4999:0": "last loaded", "6009:0": "outside" });
  assert.equal(out.range, "A1:A5000");
  assert.equal(out.partial, true);
  assert.equal(out.omittedEdits, 1);
  assert.equal(out.csv.split("\r\n").length, 5000);
  assert.ok(out.csv.endsWith("last loaded"));
  assert.ok(!out.csv.includes("outside"));
});

test("structural inserts cannot grow the CSV beyond its 50,000-cell budget", () => {
  const row = Array.from({length:201},()=>null);
  const sheet = { startRow:0, startColumn:0, totalRows:251, totalColumns:201, truncated:false,
    data:Array.from({length:251},()=>row) };
  assert.deepEqual(previewCsvRange(sheet, {}), {
    range:"A1:GR250", rows:250, columns:200, partial:true, omittedEdits:0,
  });
  assert.equal(serializePreviewCsv(sheet, {}).csv.split("\r\n").length, 250);
});

test("empty and oversized previews refuse export rather than invent cells or truncate values", () => {
  const empty = { startRow:0, startColumn:0, totalRows:0, totalColumns:0, truncated:false, data:[] };
  assert.deepEqual(previewCsvRange(empty, { "0:0": "outside" }), {
    range:"", rows:0, columns:0, partial:true, omittedEdits:1,
  });
  assert.throws(()=>serializePreviewCsv(empty, {}), /No loaded cells/);
  const one = { ...empty, totalRows:1, totalColumns:1, data:[["a"]] };
  assert.throws(()=>serializePreviewCsv(one, { "0:0": '"'.repeat(9*1024*1024) }), /size limit/);
});

test("absolute initial parse cap never describes unparsed offset rows as known blank cells", () => {
  const near = parse({
    C4999: {t:"s",v:"near"}, C5001: {t:"s",v:"last loaded"}, C5003: {t:"s",v:"not loaded"},
    "!ref":"C4999:C5003",
  });
  assert.equal(near.totalRows, 5);
  assert.equal(near.truncated, true);
  assert.deepEqual(near.data, [["near"], [null], ["last loaded"]]);
  assert.deepEqual(serializePreviewCsv(near, {"4999:2":"local"}), {
    rows:3, columns:1, range:"C4999:C5001", partial:true, omittedEdits:0,
    csv:"\uFEFFnear\r\nlocal\r\nlast loaded",
  });
  const far = parse({
    C6000: {t:"s",v:"not loaded"}, D6001: {t:"s",v:"also not loaded"}, "!ref":"C6000:D6001",
  });
  assert.equal(far.startRow,5999);
  assert.equal(far.totalRows,2);
  assert.equal(far.truncated,true);
  assert.deepEqual(far.data,[]);
  assert.throws(()=>serializePreviewCsv(far,{}),/No loaded cells/);
});

test("full save still preserves and returns far-offset worksheet contents", () => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, {
    C6000: {t:"s",v:"preserve"}, D6001: {t:"s",v:"replace"}, "!ref":"C6000:D6001",
  }, "Far");
  const buf = XLSX.write(book, {bookType:"xlsx", type:"array"});
  receive({data:{id:2,cmd:"save",buf,bookType:"xlsx",edits:{Far:[{row:6000,col:3,value:"new"}]},ops:{}}});
  assert.equal(reply.ok,true,reply.error);
  assert.deepEqual(reply.sheets[0].data,[["preserve",null],[null,"new"]]);
  assert.equal(reply.sheets[0].truncated,false);
  const saved = XLSX.read(reply.buf).Sheets.Far;
  assert.equal(saved.C6000.v,"preserve");
  assert.equal(saved.D6001.v,"new");
});
