// Manual mounted regression. Install esbuild and Playwright in a separate
// test toolchain; NODE_PATH=<test modules> node scripts/spreadsheet-clipboard-browser.mjs.
// Optional CORTEX_TEST_CHROMIUM overrides the local browser executable.
import assert from "node:assert/strict";
import { createServer } from "node:http";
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
const original = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
let saved = null, writes = 0;
const server = createServer(async (req, res) => {
  const send = (type, bytes) => { res.writeHead(200, { "Content-Type": type }); res.end(bytes); };
  if (req.method === "GET") {
    if (req.url === "/") return send("text/html", '<main id="root"></main><script type="module" src="/app.js"></script>');
    if (req.url === "/app.js") return send("text/javascript", app.outputFiles[0].contents);
    if (req.url === "/excelWorker") return send("text/javascript", worker.outputFiles[0].contents);
    if (req.url === "/api/files/1/raw") return send("application/octet-stream", original);
  }
  if (req.method === "PUT" && req.url === "/api/files/1/blob") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    saved = Buffer.concat(chunks); writes++;
    return send("application/json", '{"ok":true,"revision":1}');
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
  await cell("two lines").click();
  await cell('tab "quote"').click({ modifiers: ["Shift"] });
  await page.keyboard.press("Control+c");
  const clipboard = await page.evaluate(() => window.clipboardFixture);
  assert.equal(typeof clipboard, "string");
  await cell("replace one").click();
  await page.keyboard.press("Control+v");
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
  assert.deepEqual(errors, []);
  console.log("PASS: actual keyboard copy/paste and Save preserve multiline fields, quoted tabs, blank rows and neighboring cells.");
} finally {
  await browser?.close(); server.closeAllConnections(); server.close();
}
