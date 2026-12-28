// Manual mounted regression. Install esbuild and Playwright in a separate
// test toolchain; NODE_PATH=<test modules> node scripts/macro-workbook-browser.mjs.
// Optional CORTEX_TEST_CHROMIUM overrides the local browser executable.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = require("esbuild"), { chromium } = require("playwright");
const XLSX = require("xlsx");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const opts = { bundle: true, write: false, platform: "browser", format: "esm",
  jsx: "automatic", target: "es2022", absWorkingDir: root,
  nodePaths: [dirname(dirname(require.resolve("react/package.json"))), dirname(dirname(require.resolve("xlsx/package.json")))],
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
let data = workbook(true), writes = 0;
const server = createServer((req, res) => {
  const path = req.url.split("?")[0];
  const send = (type, bytes) => { res.writeHead(200, { "Content-Type": type }); res.end(bytes); };
  if (req.method !== "GET") { writes++; res.writeHead(405).end(); return; }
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
  assert.equal(writes, 0); assert.deepEqual(errors, []);
  console.log("PASS: macro extension, MIME and content previews cannot edit; original downloads match; ordinary XLSX remains editable.");
} finally {
  await browser?.close(); server.closeAllConnections(); server.close();
}
