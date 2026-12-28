// Manual mounted board test: install esbuild and playwright-core in a separate
// toolchain; NODE_PATH=<tool modules> NODARC_TEST_CHROMIUM=<chrome> node scripts/board-save-status-browser.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { build } = require("esbuild"), { chromium } = require("playwright-core");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Use the real Whiteboard component, Chakra layout, save scheduler and revision
// responses. Replace only the drawing library, socket and workspace API wrapper:
// the latter reexports the actual loadBoard/saveBoard HTTP implementations.
const canvas = `
import React from "react";
export function Excalidraw({ excalidrawAPI, onChange }) {
  const elements = React.useRef([]);
  React.useEffect(() => { excalidrawAPI({
    addFiles() {}, updateScene() {}, getAppState: () => ({}), getFiles: () => ({}),
    getSceneElementsIncludingDeleted: () => elements.current,
  }); }, []);
  return <button onClick={() => {
    elements.current = [...elements.current, { id: String(elements.current.length), version: 1 }];
    onChange(elements.current, {selectedElementIds: {}}, {});
  }}>Draw a stroke</button>;
}
export const reconcileElements = local => local;
export const serializeAsJSON = (elements, appState, files) => JSON.stringify({ elements, appState, files });
`;
const app = await build({ absWorkingDir: root, bundle: true, write: false,
  minify: true, platform: "browser", format: "esm", jsx: "automatic",
  nodePaths: [dirname(dirname(require.resolve("react/package.json")))],
  define: { "process.env.NODE_ENV": '"production"' },
  stdin: { loader: "jsx", resolveDir: root, contents: `
    import React from "react"; import {createRoot} from "react-dom/client";
    import {ChakraProvider,Flex} from "@chakra-ui/react"; import Whiteboard from "./src/Whiteboard";
    const root=createRoot(document.querySelector("main"));
    window.visit=(id)=>root.render(<ChakraProvider><Flex direction="column" h="90vh">
      <Whiteboard file={{id,doc_id:"fixture-"+id}}/></Flex></ChakraProvider>);
    window.visit(7);` },
  plugins: [{ name: "board-fixture", setup(b) {
    b.onResolve({filter:/^(@excalidraw\/excalidraw(?:\/index.css)?|\.\/api|\.\/boardCollab)$/},
      args => ({path:args.path, namespace:"fixture"}));
    b.onLoad({filter:/.*/,namespace:"fixture"}, ({path}) => ({
      resolveDir:root, loader:"jsx",
      contents: path.endsWith("index.css") ? "" : path === "./api" ?
        'export {loadBoard,saveBoard} from "./src/boardAccess.ts";' :
        path === "./boardCollab" ? 'export default class { dispose(){} setScene(){} setSelection(){} }' : canvas,
    }));
  } }],
});
const browser = await chromium.launch({headless:true,
  ...(process.env.NODARC_TEST_CHROMIUM ? {executablePath:process.env.NODARC_TEST_CHROMIUM} : {})});
try {
  const page = await browser.newPage({viewport:{width:390,height:840}});
  const errors = [], held = [];
  let puts = 0, revision = 0, deny = false;
  page.on("pageerror", err => errors.push(err.message));
  const origin = "http://fixture.invalid";
  // No external networking, accounts or real data. Hold individual writes so
  // the race between a new stroke and an older successful ACK is deterministic.
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/") return route.fulfill({contentType:"text/html",body:'<main></main><script type="module" src="/app.js"></script>'});
    if (url.pathname === "/app.js") return route.fulfill({contentType:"application/javascript",body:app.outputFiles[0].text});
    if (/^\/api\/files\/(7|8)\/raw$/.test(url.pathname) && route.request().method() === "GET") {
      if (deny && url.pathname.includes("/7/")) return route.fulfill({status:403,body:""});
      return route.fulfill({contentType:"application/json",headers:{"X-Cortex-Revision":String(revision)},body:"{}"});
    }
    if (url.pathname === "/api/files/7/blob" && route.request().method() === "PUT") {
      puts++;
      if (puts === 1 || puts === 4) return route.fulfill({status:503,body:""});
      held.push(route);
      return;
    }
    return route.fulfill({status:404,body:""});
  });
  await page.goto(origin, {waitUntil:"domcontentloaded"});
  const stroke = page.getByRole("button", {name:"Draw a stroke"});
  const status = page.getByRole("status").filter({hasText:"Keep this board open"});
  const waitHeld = async () => {
    for (let i=0; !held.length && i<150; i++) await new Promise(r=>setTimeout(r,100));
    assert.ok(held.length, "expected held PUT"); return held.shift();
  };
  const confirm = route => route.fulfill({json:{ok:true,revision:++revision}});
  await stroke.click(); await status.waitFor();
  assert.equal(await stroke.evaluate(e=>e===document.activeElement),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  const retry = await waitHeld();
  await stroke.click(); await confirm(retry);
  const newer = await waitHeld();
  assert.equal(await status.count(),1,"an ACK for the older batch must not clear the warning");
  await confirm(newer); await status.waitFor({state:"detached"});
  await stroke.click(); await status.waitFor();
  deny=true;
  await page.getByText("This board is no longer available.").waitFor();
  assert.equal(await status.count(),0);
  await page.evaluate(()=>window.visit(8)); await stroke.waitFor();
  assert.equal(await status.count(),0,"new board must start without the old warning");
  assert.equal(puts,4); assert.deepEqual(errors,[]);
  console.log("PASS mounted board save status: failure, older ACK, current ACK, denial, new visit, narrow screen and preserved focus.");
} finally { await browser.close(); }
