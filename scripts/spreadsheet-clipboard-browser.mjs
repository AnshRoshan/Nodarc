// Manual mounted regression. Install esbuild and playwright-core in a separate
// test toolchain; NODE_PATH=<test modules> node scripts/spreadsheet-clipboard-browser.mjs.
// Optional CORTEX_TEST_CHROMIUM overrides the local browser executable.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
    import SpreadsheetView from "./src/Spreadsheet";
    const file={ id:1, path:"Team.xlsx", mime:"", kind:"binary" };
    createRoot(document.querySelector("#root")).render(<ChakraProvider><SpreadsheetView file={file}/></ChakraProvider>);` } }),
  build({ ...opts, entryPoints: ["src/excelWorker.ts"] }),
]);
const rows = [
  ["Source", "Target", "Untouched"],
  ["two\nlines", "replace one", "guard one"],
  [null, "clear me", "guard two"],
  ['tab\t"quote"', "replace three", "guard three"],
];
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Team");
const layout = XLSX.utils.aoa_to_sheet([["Merged title"],["First","Second"],[],["Surviving title"],[],["Guard"]]);
layout["!merges"] = ["A1:B1","A4:A5"].map(XLSX.utils.decode_range);
XLSX.utils.book_append_sheet(wb, layout, "Layout");
const original = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
let saved = null, writes = 0;
const server = createServer(async (req, res) => {
  const send = (type, bytes, headers = {}) => { res.writeHead(200, { "Content-Type": type, ...headers }); res.end(bytes); };
  if (req.method === "GET") {
    if (req.url === "/") return send("text/html", '<main id="root"></main><script type="module" src="/app.js"></script>');
    if (req.url === "/app.js") return send("text/javascript", app.outputFiles[0].contents);
    if (req.url === "/excelWorker") return send("text/javascript", worker.outputFiles[0].contents);
    if (req.url === "/api/files/1/raw") return send("application/octet-stream", saved ?? original, {"X-Cortex-Revision": String(writes)});
  }
  if (req.method === "PUT" && req.url === "/api/files/1/blob") {
    assert.equal(req.headers["x-cortex-revision"], String(writes));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    saved = Buffer.concat(chunks); writes++;
    return send("application/json", JSON.stringify({ok:true,revision:writes}));
  }
  res.writeHead(404).end();
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
let browser;
try {
  browser = await chromium.launch({ headless: true,
    ...(process.env.CORTEX_TEST_CHROMIUM ? { executablePath: process.env.CORTEX_TEST_CHROMIUM } : {}) });
  const page = await browser.newPage(), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const base = "http://127.0.0.1:" + server.address().port;
  await page.route("**/*", route => new URL(route.request().url()).origin === base
    ? route.continue() : route.abort());
  // Exercise real keyboard actions and the grid, not the host's clipboard.
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: {
    writeText: async text => { window.clipboardFixture = text; },
    readText: async () => window.clipboardFixture,
  } }));
  await page.goto(base);
  const cell = name => page.getByRole("cell", { name, exact: true });
  const copied = () => page.evaluate(() => window.clipboardFixture);
  const headerCopy = async (header, name) => {
    await header.click({ button: "right" });
    await page.getByRole("menuitem", { name, exact: true }).click();
    return copied();
  };
  await cell("guard one").click();
  assert.equal(await headerCopy(page.getByRole("rowheader", {name:"3", exact:true}), "Copy row 3"),
    '""\tclear me\tguard two');
  await cell("guard one").click();
  assert.equal(await headerCopy(page.getByRole("columnheader", {name:"Source", exact:true}), "Copy column A"),
    'Source\n"two\nlines"\n""\n"tab\t""quote"""');
  assert.equal(writes, 0);

  // The blank counter at the left stays above the numbered gutter. Column
  // B lines up with B1 both before and after scrolling a narrow worksheet.
  await page.setViewportSize({width:320,height:600});
  const geometry = async (offset) => page.locator("table").evaluate((table, x) => {
    const scroll = table.parentElement;
    scroll.scrollLeft = x;
    const position = e => e.getBoundingClientRect().left;
    return {
      moved: scroll.scrollLeft,
      corner: position(table.tHead.rows[0].cells[0]),
      gutter: position(table.tBodies[0].rows[0].cells[0]),
      column: position(table.tHead.rows[0].cells[2]),
      value: position(table.tBodies[0].rows[0].cells[2]),
    };
  }, offset);
  for (const offset of [0, 60]) {
    const {moved,corner,gutter,column,value} = await geometry(offset);
    assert.ok(Math.abs(corner-gutter) < 1 && Math.abs(column-value) < 1);
    if (offset) assert.ok(moved > 0, "worksheet actually scrolled");
  }
  await geometry(0);
  await page.setViewportSize({width:1280,height:720});
  await cell("two lines").click();
  await cell('tab "quote"').click({ modifiers: ["Shift"] });
  await page.keyboard.press("Control+c");
  const clipboard = await page.evaluate(() => window.clipboardFixture);
  assert.equal(typeof clipboard, "string");
  await cell("replace one").click();
  await page.keyboard.press("Control+v");
  await cell("guard one").click();
  assert.equal(await headerCopy(page.getByRole("rowheader", {name:"2", exact:true}), "Copy row 2"),
    '"two\nlines"\t"two\nlines"\tguard one');
  assert.equal(writes, 0); // copying an edited row does not save it
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("Spreadsheet saved", { exact: true }).waitFor();
  await cell("guard one").click();
  await page.evaluate(() => window.clipboardFixture = 'valid first row\n"malformed');
  await page.keyboard.press("Control+v");
  await page.getByText("Nothing pasted", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Save", exact: true }).isDisabled(), true);
  assert.equal(writes, 1);
  const sheet = XLSX.read(saved).Sheets.Team;
  assert.deepEqual([sheet.B2?.v, sheet.B3?.v, sheet.B4?.v], [rows[1][0], undefined, rows[3][0]]);
  assert.deepEqual([sheet.C2?.v, sheet.C3?.v, sheet.C4?.v], rows.slice(1).map(r => r[2]));
  assert.equal(sheet["!ref"], "A1:C4");
  // A displayed stock code must survive an explicit save and actual reopen
  // as text. Preview CSV exports literal digits, with no shared file write.
  await cell("guard one").click();
  await page.evaluate(() => window.clipboardFixture = "00127");
  await page.keyboard.press("Control+v");
  await cell("00127").waitFor();
  // A pasted, unsaved edit replaces the old value for search. Filtering
  // must not mutate or save the shared workbook, or discard pending edits.
  const search = page.getByRole("textbox", {name:"Search Team"});
  await search.fill("00127");
  await cell("00127").waitFor();
  assert.equal(await page.getByRole("rowheader",{name:"2",exact:true}).count(),1);
  await search.fill("guard one");
  await page.getByText("No cells match “guard one”", {exact:true}).waitFor();
  await search.fill("");
  await cell("00127").waitFor();
  assert.ok(await page.getByRole("button",{name:"Save",exact:true}).isEnabled());
  assert.equal(writes,1);
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export preview CSV" }).click();
  const dl = await downloadPromise;
  const stream = await dl.createReadStream(), chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.match(Buffer.concat(chunks).toString("utf8"), /,00127(?:\r?\n|$)/);
  assert.equal(writes, 1);
  await page.getByRole("button", {name:"Save",exact:true}).click();
  await page.waitForFunction(() => [...document.querySelectorAll("button")]
    .some(button => button.textContent.trim() === "Save" && button.disabled));
  assert.equal(writes, 2);
  const code = XLSX.read(saved).Sheets.Team.C2;
  assert.deepEqual([code.t,code.v], ["s","00127"]);
  await page.reload();
  await cell("00127").waitFor();
  // A structural edit changes only local preview state until an explicit
  // save. Read actual reopened workbook bytes, not visual grid approximations.
  await page.getByRole("button", {name:"Layout",exact:true}).click();
  await cell("Merged title").click();
  await page.getByRole("button", {name:"+ Row",exact:true}).click();
  assert.equal(writes,2);
  await page.getByRole("button", {name:"Save",exact:true}).click();
  await page.waitForFunction(() => [...document.querySelectorAll("button")]
    .some(button => button.textContent.trim() === "Save" && button.disabled));
  assert.equal(writes,3);
  const layoutSaved = XLSX.read(saved).Sheets.Layout;
  assert.deepEqual(layoutSaved["!merges"].map(XLSX.utils.encode_range), ["A2:B2","A5:A6"]);
  assert.equal(layoutSaved.A2.v,"Merged title");
  await cell("Surviving title").click();
  await page.getByRole("button", {name:"Delete selected rows"}).click();
  await page.getByRole("button", {name:"Save",exact:true}).click();
  await page.getByText(/Cannot delete the leading row or column of a surviving merged cell/).waitFor();
  assert.equal(writes,3);
  assert.ok(await page.getByRole("button", {name:"Save",exact:true}).isEnabled());
  assert.deepEqual(errors, []);
  console.log("PASS: named header copy, scrolled gutter alignment, keyboard copy/paste and Save preserve exact spreadsheet data, including filtered unsaved values, padded IDs and merged headings; rejected merge edit made no write.");
} finally {
  await browser?.close(); server.closeAllConnections(); server.close();
}
