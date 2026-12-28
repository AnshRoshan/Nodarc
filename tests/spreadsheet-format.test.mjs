import assert from "node:assert/strict";
import test from "node:test";
import * as XLSX from "xlsx";

import {
  intendedWorkbookFormat,
  sourceWorkbookFormat,
} from "../src/spreadsheetFormat.ts";

let receive, reply;
globalThis.self = {
  addEventListener: (_, fn) => {
    receive = fn;
  },
  postMessage: (value) => {
    reply = value;
  },
};
await import("../src/excelWorker.ts");
function run(input) {
  receive({ data: { id: 1, ...input } });
  return reply;
}
function fixture(type) {
  const b = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    b,
    XLSX.utils.aoa_to_sheet([["Code"], ["Original"]]),
    "Ledger",
  );
  return XLSX.write(b, { bookType: type, type: "array" });
}
const edit = { Ledger: [{ row: 1, col: 0, value: "Updated" }] };

test("recognized suffix takes precedence; otherwise MIME, not XLSX, supplies the format hint", () => {
  assert.equal(
    intendedWorkbookFormat(
      "Q3-ledger.bin",
      "Application/Vnd.Ms-Excel; charset=binary",
    ),
    "xls",
  );
  assert.equal(
    intendedWorkbookFormat(
      "Quarter",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ),
    "xlsx",
  );
  assert.equal(
    intendedWorkbookFormat("Records.raw", "text/csv; charset=utf-8"),
    "csv",
  );
  assert.equal(
    intendedWorkbookFormat("report.XLSX", "application/octet-stream"),
    "xlsx",
  );
  assert.equal(
    intendedWorkbookFormat("report.CSV", "application/vnd.ms-excel"),
    "csv",
  );
  assert.equal(intendedWorkbookFormat("xls", "application/octet-stream"), null);
});

for (const type of ["xls", "xlsx", "csv"]) {
  test(`${type}: matching output retains its container and reopened edited value`, () => {
    const buf = fixture(type);
    const probe = run({ buf });
    assert.equal(probe.ok, true, probe.error);
    assert.equal(probe.sourceFormat, type);
    const sheet = type === "csv" ? "Sheet1" : "Ledger";
    const r = run({
      cmd: "save",
      bookType: type,
      buf,
      ops: {},
      edits: { [sheet]: edit.Ledger },
    });
    assert.equal(r.ok, true, r.error);
    assert.equal(run({ buf: r.buf }).sourceFormat, type);
    const out = XLSX.read(r.buf);
    assert.equal(out.Sheets[sheet].A2.v, "Updated");
    const bytes = new Uint8Array(r.buf);
    if (type === "xls")
      assert.deepEqual(
        [...bytes.slice(0, 8)],
        [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1],
      );
    if (type === "xlsx")
      assert.deepEqual([...bytes.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
    if (type === "csv")
      assert.equal(new TextDecoder().decode(r.buf).trim(), "Code\nUpdated");
  });
}

test("full save refuses mismatched native formats and unsupported parseable ZIP sheets without replacement bytes", () => {
  for (const [source, requested] of [
    ["xls", "xlsx"],
    ["xlsx", "xls"],
    ["xlsx", "csv"],
    ["csv", "xlsx"],
    ["ods", "xlsx"],
  ]) {
    const buf = fixture(source);
    const r = run({
      cmd: "save",
      bookType: requested,
      buf,
      ops: {},
      edits: edit,
    });
    assert.equal(r.ok, false, `${source} to ${requested}`);
    assert.match(r.error, /Cannot preserve this file's source format/);
    assert.equal("buf" in r, false);
    assert.equal(
      XLSX.read(buf).Sheets[source === "csv" ? "Sheet1" : "Ledger"].A2.v,
      "Original",
    );
  }
});

test("ambiguous markup, non-UTF-8 text, and raw legacy binary streams are not silently treated as CSV", () => {
  const enc = new TextEncoder();
  for (const text of [
    "   <table><tr><td>Data</td></tr></table>",
    " ".repeat(8200) + "<?xml version='1.0'?><Workbook/>",
    "ID;P\nP;FGeneral",
    "TABLE\n0,1\nCSV conversion",
    "A\u0000B",
  ]) {
    assert.equal(
      sourceWorkbookFormat(enc.encode(text).buffer, "other"),
      "unsupported",
    );
  }
  assert.equal(
    sourceWorkbookFormat(new Uint8Array([65, 10, 0xc3]).buffer, "other"),
    "unsupported",
  );
  assert.equal(
    sourceWorkbookFormat(new Uint8Array([9, 8, 16, 0]).buffer, "legacy"),
    "unsupported",
  );
  assert.equal(
    sourceWorkbookFormat(
      enc.encode("name\n" + "é".repeat(8200)).buffer,
      "other",
    ),
    "csv",
  );
});
