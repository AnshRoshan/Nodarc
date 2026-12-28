// Manual mounted regression. Install esbuild and playwright-core in a separate
// test toolchain; NODE_PATH=<test modules> node scripts/macro-workbook-browser.mjs.
// Optional CORTEX_TEST_CHROMIUM overrides the local browser executable.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { legacyFormulaFixture, xlsxFormulaFixture } from "../tests/fixtures/formula-workbook.mjs";

const require = createRequire(import.meta.url);
const { build } = require("esbuild"), { chromium } = require("playwright-core");
const XLSX = require("xlsx");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const opts = { bundle: true, write: false, platform: "browser", format: "esm",
  jsx: "automatic", target: "es2022", absWorkingDir: root,
  nodePaths: [dirname(dirname(require.resolve("react/package.json"))), dirname(dirname(require.resolve("xlsx")))],
  define: { "process.env.NODE_ENV": '"production"' } };
const [app, worker] = await Promise.all([
  build({ ...opts, stdin: { loader: "jsx", resolveDir: root, contents: `
    import React from "react"; import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import SpreadsheetView, {isSpreadsheet} from "./src/Spreadsheet";
    const params=new URLSearchParams(location.search);
    const file={id:1,path:params.get("name"),mime:params.get("mime")||"",kind:"binary"};
    createRoot(document.querySelector("#root")).render(<ChakraProvider>{isSpreadsheet(file.mime,file.path)
      ? <SpreadsheetView file={file}/> : "Unrecognized file"}</ChakraProvider>);` } }),
  build({ ...opts, entryPoints: ["src/excelWorker.ts"] }),
]);
function workbook(withMarker) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Budget"], ["Original"]]), "Budget");
  if (withMarker) wb.vbaraw = new Uint8Array([1, 2, 3, 4]); // inert bytes only
  return XLSX.write(wb, { type: "buffer", bookType: withMarker ? "xlsm" : "xlsx" });
}
let data = workbook(true), writes = 0, allowWrite = false, conflict = false;
const server = createServer(async (req, res) => {
  const path = req.url.split("?")[0];
  const send = (type, bytes) => { res.writeHead(200, { "Content-Type": type }); res.end(bytes); };
  if (req.method !== "GET") {
    writes++;
    if (!allowWrite || req.method !== "PUT" || path !== "/api/files/1/blob") {
      res.writeHead(405).end(); return;
    }
    assert.equal(req.headers["x-cortex-revision"],"0");
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    if (conflict) { res.writeHead(409).end(); return; }
    data=Buffer.concat(chunks);
    return send("application/json",JSON.stringify({ok:true,revision:1}));
  }
  if (path === "/") return send("text/html", '<main id="root"></main><script type="module" src="/app.js"></script>');
  if (path === "/app.js") return send("text/javascript", app.outputFiles[0].contents);
  if (path === "/excelWorker") return send("text/javascript", worker.outputFiles[0].contents);
  if (["/api/files/1/raw", "/api/files/1/download"].includes(path)) return send("application/octet-stream", data);
  res.writeHead(404).end();
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
let browser;
try {
  browser = await chromium.launch({ headless: true,
    ...(process.env.CORTEX_TEST_CHROMIUM ? { executablePath: process.env.CORTEX_TEST_CHROMIUM } : {}) });
  const page = await browser.newPage({ acceptDownloads: true, viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const base = "http://127.0.0.1:" + server.address().port + "/";
  await page.route("**/*", route => new URL(route.request().url()).origin === new URL(base).origin
    ? route.continue() : route.abort());
  const visit = (name, mime = "") => page.goto(base + "?" + new URLSearchParams({ name, mime }));
  const cell = page.getByRole("cell", { name: "Original", exact: true });
  const formula = page.getByRole("textbox", { name: "Formula bar" });
  const save = page.getByRole("button", { name: "Save", exact: true });
  const editedCopy=page.getByRole("button",{name:"Download edited workbook",exact:true});
  for (const [name, mime, marker] of [
    ["Budget.XLSM", "", false],                         // declared extension
    ["Budget.bin", "application/vnd.ms-excel.sheet.macroEnabled.12", false], // declared MIME
    ["Renamed.xlsx", "", true],                         // only original contents identify VBA
  ]) {
    data = workbook(marker);
    await visit(name, mime);
    await cell.dblclick();
    await page.getByText(/Read-only preview: saving this workbook here/).waitFor();
    assert.equal(await formula.getAttribute("readonly"), "");
    assert.equal(await cell.locator("input").count(), 0);
    assert.equal(await save.count(), 0);
    assert.equal(await editedCopy.count(),0);
    assert.equal(await page.getByRole("button", { name: "+ Row", exact: true }).count(), 0);
    const pending = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download shared spreadsheet file" }).click();
    const download = await pending;
    assert.equal(download.suggestedFilename(), name);
    assert.deepEqual(await readFile(await download.path()), data);
  }
  data = workbook(false);
  await visit("Ordinary.xlsx");
  await cell.click();
  await formula.fill("Local edit");
  assert.equal(await save.isEnabled(), true);
  assert.equal(await page.getByText(/Read-only preview: saving this workbook here/).count(), 0);
  assert.equal(writes, 0);

  // A genuine BIFF8 formula cannot be round-tripped by the XLS writer.
  data=legacyFormulaFixture();
  for (const name of ["Legacy.xls", "Renamed.xlsx"]) {
    await visit(name);
    await page.getByText(/Read-only preview: to preserve formulas in legacy XLS/).waitFor();
    assert.equal(await formula.getAttribute("readonly"), "");
    assert.equal(await save.count(),0);
    assert.equal(await editedCopy.count(),0);
    assert.equal(await page.getByRole("button", {name:"+ Row",exact:true}).count(),0);
    const legacyDownload=page.waitForEvent("download");
    await page.getByRole("button",{name:"Download shared spreadsheet file"}).click();
    assert.deepEqual(await readFile(await (await legacyDownload).path()),data);
    assert.equal(writes,0);
  }
  data=xlsxFormulaFixture();
  await visit("Misnamed.csv", "text/csv");
  await page.getByText(/Read-only preview: saving this workbook as CSV would discard its formulas/).waitFor();
  assert.equal(await save.count(),0);
  assert.equal(writes,0);

  // A cross-sheet formula prevents structural actions on a different sheet,
  // not ordinary input changes to an XLSX.
  data=xlsxFormulaFixture();
  await visit("Calculations.xlsx");
  await page.getByText(/You can edit cell values, but row and column changes are unavailable/).waitFor();
  assert.equal(await page.getByRole("button",{name:"+ Row",exact:true}).count(),0);
  const amount=page.getByRole("cell",{name:"4",exact:true});
  await amount.click({button:"right"});
  assert.equal(await page.getByRole("menuitem",{name:"Insert row above"}).count(),0);
  await page.keyboard.press("Escape");
  await amount.click();
  await formula.fill("7");
  allowWrite=true;
  await save.click();
  await page.getByText("Spreadsheet saved",{exact:true}).waitFor();
  allowWrite=false;
  const reopened=XLSX.read(data);
  assert.equal(reopened.Sheets.Data.A2.v,7);
  assert.equal(reopened.Sheets.Totals.A1.f,"SUM(Data!A2:A3)");
  assert.equal(writes,1);

  // A formula below the bounded preview cannot pre-disable the toolbar.
  // The actual full save worker must still stop before a shared PUT.
  data=xlsxFormulaFixture(6002);
  await visit("Long-sheet.xlsx");
  await page.getByRole("button",{name:"+ Row",exact:true}).click();
  await save.click();
  await page.getByText(/Row and column changes cannot be saved in a workbook with formulas/).waitFor();
  assert.equal(writes,1);
  assert.equal(await save.isEnabled(),true);
  // Local download uses the same authoritative structural formula guard.
  const beforeBlockedCopy=writes, unexpected=[];
  const recordDownload=d=>unexpected.push(d.suggestedFilename());
  page.on("download",recordDownload);
  await editedCopy.click();
  await page.waitForFunction(()=>[...document.querySelectorAll("button")].some(b=>b.textContent.trim()==="Download edited workbook"&&!b.disabled));
  assert.deepEqual(unexpected,[]);
  page.off("download",recordDownload);
  assert.equal(writes,beforeBlockedCopy);
  // MIME-only XLS, XLSX and CSV must never silently change their file
  // format after an edit. Check actual bytes written and reopened values.
  for (const [type, name, mime] of [
    ["xls","Q3-ledger.bin","application/vnd.ms-excel"],
    ["xlsx","Quarter","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["csv","Records.raw","text/csv; charset=utf-8"],
  ]) {
    const source = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(source,XLSX.utils.aoa_to_sheet([["Code"],["Original"]]),"Ledger");
    data = XLSX.write(source,{bookType:type,type:"buffer"});
    const before=writes;
    await visit(name,mime);
    await cell.click();
    await formula.fill("Updated");
    allowWrite=true;
    await save.click();
    await page.getByText("Spreadsheet saved",{exact:true}).waitFor();
    allowWrite=false;
    assert.equal(writes,before+1);
    const reopened=XLSX.read(data);
    assert.equal(reopened.Sheets[reopened.SheetNames[0]].A2.v,"Updated");
    if (type==="xlsx") assert.equal(data.subarray(0,4).toString("hex"),"504b0304");
    if (type==="csv") assert.equal(new TextDecoder().decode(data).trim(),"Code\nUpdated");
    if (type==="xls") {
      assert.equal(data.subarray(0,8).toString("hex"),"d0cf11e0a1b11ae1");
      const lastShared=Buffer.from(data);
      await visit(name,mime);
      await page.getByRole("cell",{name:"Updated",exact:true}).click();
      await formula.fill("Recovery value");
      conflict=true; allowWrite=true;
      await save.click();
      const recovery=page.getByRole("button",{name:"Download unsaved local copy"});
      await recovery.waitFor();
      allowWrite=false; conflict=false;
      const pending=page.waitForEvent("download");
      await recovery.click();
      const download=await pending;
      assert.equal(download.suggestedFilename(),"Q3-ledger-unsaved-copy.xls");
      const bytes=await readFile(await download.path());
      assert.equal(bytes.subarray(0,8).toString("hex"),"d0cf11e0a1b11ae1");
      assert.equal(XLSX.read(bytes).Sheets.Ledger.A2.v,"Recovery value");
      assert.equal(writes,before+2);
      assert.deepEqual(data,lastShared);

      await visit("Mislabeled.xlsx","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      await page.getByText(/Read-only preview: the file's original format cannot be safely saved/).waitFor();
      assert.equal(await save.count(),0);
    assert.equal(await editedCopy.count(),0);
      const originalDownload=page.waitForEvent("download");
      await page.getByRole("button",{name:"Download shared spreadsheet file"}).click();
      assert.deepEqual(await readFile(await (await originalDownload).path()),lastShared);
      assert.equal(writes,before+2);
    }
  }
  assert.deepEqual(errors, []);
  console.log("PASS: macro extension, MIME and content previews cannot edit; original downloads match; native XLS formula source remains intact; ordinary XLSX edits preserve formulas, and MIME-only XLS/XLSX/CSV saves and recovery copies retain their format.");
} finally {
  await browser?.close(); server.closeAllConnections(); server.close();
}
