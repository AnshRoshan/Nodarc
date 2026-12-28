// Manual actual-canvas regression. Install esbuild and playwright-core in a test
// toolchain; NODE_PATH=<modules> NODARC_TEST_CHROMIUM=<chrome> node scripts/board-hydration-browser.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { defaultBoardFonts } from "./board-font-assets.mjs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = require("esbuild"), { chromium } = require("playwright-core");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const assets = defaultBoardFonts(root);
// Exercise the actual deployed policy, not just a font-specific approximation.
const server = readFileSync(resolve(root, "rustpad-server/src/lib.rs"), "utf8");
const policy = server.match(/const CSP: &str = "([^"]+)";/)[1].replace(/\\\n\s*/g, " ");
const bundle = await build({
  absWorkingDir: root, bundle: true, write: false, outdir: "out", minify: true,
  platform: "browser", format: "esm", target: "es2022", jsx: "automatic",
  conditions: ["production"],
  loader: { ".woff2":"dataurl", ".woff":"dataurl", ".ttf":"dataurl", ".svg":"dataurl", ".png":"dataurl" },
  nodePaths: [dirname(dirname(require.resolve("react/package.json")))],
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV":"false", "import.meta.env.PROD":"true" },
  stdin: { resolveDir: root, sourcefile: "fixture.jsx", loader: "jsx", contents: `
    import React from "react"; import {createRoot} from "react-dom/client";
    import {ChakraProvider,Flex,extendTheme} from "@chakra-ui/react"; import Whiteboard from "./src/Whiteboard";
    const mode = location.search.includes("dark") ? "dark" : "light";
    const theme=extendTheme({config:{initialColorMode:mode,useSystemColorMode:false}});
    createRoot(document.querySelector("main")).render(<ChakraProvider theme={theme}
      colorModeManager={{type:"localStorage",get:()=>mode,set(){}}}>
      <Flex direction="column" h="98vh"><Whiteboard file={{id:7}}/></Flex></ChakraProvider>);` },
  plugins: [{name:"fixture-transport",setup(b) {
    b.onResolve({filter:/^(\.\/api|\.\/boardCollab)$/}, args =>
      args.importer.endsWith("Whiteboard.tsx") ? {path:args.path,namespace:"fixture"} : undefined);
    b.onLoad({filter:/.*/,namespace:"fixture"}, ({path})=>({resolveDir:root,
      contents:path==="./api" ? 'export {loadBoard,saveBoard} from "./src/boardAccess.ts";' :
        'export default class { constructor(opts){window.receiveScene=scene=>opts.onScene(scene,()=>true)} dispose(){} setScene(){} setSelection(){} setPointer(){} }',
    }));
  } }],
});
const js=bundle.outputFiles.find(f=>f.path.endsWith(".js")).text;
const css=bundle.outputFiles.find(f=>f.path.endsWith(".css")).text;
const browser=await chromium.launch({headless:true,
  ...(process.env.NODARC_TEST_CHROMIUM ? {executablePath:process.env.NODARC_TEST_CHROMIUM} : {})});
const sleep = ms => new Promise(r=>setTimeout(r,ms));
try {
  const origin="http://fixture.invalid";
  for (const [theme, background, interactive] of [
    ["light", "#ffffff", false], ["dark", "#e7f5ff", false],
    ["dark", null, false], ["light", null, true],
  ]) {
    const page=await browser.newPage({viewport:{width:1050,height:760}});
    const puts=[],errors=[], fontUrls=[], outsideFontRequests=[];
    let rev=4, reads=0;
    let data={type:"excalidraw",version:2,elements:[],appState:background?{viewBackgroundColor:background}:{}};
    page.on("pageerror",e=>errors.push(e.message));
    await page.route("**/*", async route=>{
      const url=new URL(route.request().url());
      if (url.origin!==origin) {
        if (route.request().resourceType()==="font") outsideFontRequests.push(url.href);
        return route.abort();
      }
      if (url.pathname.startsWith("/board-assets/")) {
        const bytes=assets.get(url.pathname.slice(1));
        if (!bytes) return route.fulfill({status:404,body:""});
        fontUrls.push(url.pathname);
        return route.fulfill({contentType:"font/woff2",body:bytes});
      }
      if (url.pathname==="/") return route.fulfill({headers:{"Content-Security-Policy":policy},contentType:"text/html",body:'<link rel="stylesheet" href="/app.css"><main></main><script type="module" src="/app.js"></script>'});
      if (url.pathname==="/app.js") return route.fulfill({contentType:"application/javascript",body:js});
      if (url.pathname==="/app.css") return route.fulfill({contentType:"text/css",body:css});
      if (url.pathname==="/api/files/7/raw" && route.request().method()==="GET") {
        reads++;
        return route.fulfill({headers:{"X-Cortex-Revision":String(rev)},json:data});
      }
      if (url.pathname==="/api/files/7/blob" && route.request().method()==="PUT") {
        assert.equal(route.request().headers()["x-cortex-revision"],String(rev));
        data=route.request().postDataJSON(); puts.push(data);
        return route.fulfill({json:{ok:true,revision:++rev}});
      }
      return route.fulfill({status:404,body:""});
    });
    await page.goto(origin+"/?"+theme,{waitUntil:"domcontentloaded"});
    const canvas=page.locator("canvas.interactive");
    await canvas.waitFor();
    await page.waitForFunction(()=>typeof window.receiveScene==="function");
    await page.waitForTimeout(1800); // beyond the actual autosave debounce
    assert.equal(puts.length,0,`opening ${theme} board with ${background??"implicit color"} must not PUT`);
    // A fresh remote revision with identical content is not a local edit either.
    rev++; const before=reads;
    for(let i=0;reads===before&&i<50;i++) await sleep(100);
    assert.ok(reads>before,"expected mounted board to poll its latest revision");
    await page.waitForTimeout(1200); assert.equal(puts.length,0);
    if(interactive){
      // A peer's real scene update changes the displayed color without making
      // the observer write. A subsequent genuine drawing must preserve it.
      const peerColor="#e7f5ff";
      await page.evaluate(color=>window.receiveScene({elements:[],appState:{viewBackgroundColor:color}}),peerColor);
      data={...data,appState:{viewBackgroundColor:peerColor}};
      await page.waitForTimeout(1000); assert.equal(puts.length,0);
      await page.locator('label[title^="Rectangle"]').click();
      const box=await canvas.boundingBox();
      await page.mouse.move(box.x+350,box.y+280);await page.mouse.down();
      await page.mouse.move(box.x+550,box.y+390,{steps:6});await page.mouse.up();
      for(let i=0;!puts.length&&i<60;i++) await sleep(100);
      assert.ok(puts.at(-1)?.elements.some(e=>e.type==="rectangle"));
      assert.equal(puts.at(-1).appState.viewBackgroundColor,peerColor);
      await page.getByTestId("main-menu-trigger").click();
      const swatch=page.locator('.dropdown-menu [data-testid^="color-top-pick-"]').filter({visible:true});
      const choice=await swatch.evaluateAll(buttons=>buttons.find(b=>b.title!== "#e7f5ff")?.title);
      assert.ok(choice,"a real canvas background swatch is available");
      await page.getByTestId("color-top-pick-"+choice).last().click();
      for(let i=0;puts.at(-1).appState.viewBackgroundColor!==choice&&i<60;i++) await sleep(100);
      assert.equal(puts.at(-1).appState.viewBackgroundColor,choice);
      // A text tool gesture should use the actual default face on-instance,
      // without weakening CSP or depending on a third-party font request.
      await page.keyboard.press("Escape");
      await page.locator('label[title^="Text"]').click();
      await canvas.click({position:{x:340,y:450}});
      await page.keyboard.type("Workspace note"); await page.keyboard.press("Escape");
      await page.waitForFunction(()=>[...document.fonts].some(f=>
        f.family==="Excalifont" && f.status==="loaded"));
      for(let i=0;!puts.at(-1).elements.some(e=>e.text==="Workspace note")&&i<60;i++) await sleep(100);
      assert.ok(puts.at(-1).elements.some(e=>e.type==="text"&&e.fontFamily===5&&e.text==="Workspace note"));
      assert.ok(fontUrls.length>0); assert.deepEqual(outsideFontRequests,[]);

    }
    assert.deepEqual(errors,[]); await page.close();
  }
  console.log("PASS genuine Excalidraw: sparse/explicit light and dark scenes, remote revisions, received color, local rectangle and explicit color edit, self-hosted default face under production CSP.");
} finally { await browser.close(); }
