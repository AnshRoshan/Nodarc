// Optional mounted regression: NODE_PATH=<app and test modules> node scripts/reaction-review-browser.mjs
// Requires esbuild, Playwright and local Chromium; no real accounts or server.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const { chromium } = (() => {
  try { return require("playwright"); } catch { return require("playwright-core"); }
})();
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundle = await build({
  absWorkingDir: root, bundle: true, write: false, jsx: "automatic", target: "es2022",
  nodePaths: [dirname(dirname(require.resolve("react/package.json")))],
  define: { "process.env.NODE_ENV": '"production"' },
  stdin: { resolveDir: root, loader: "jsx", contents: `
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import theme from "./src/theme";
    import ChatView, {DEFAULT_PREFS} from "./src/ChatView";
    const me={id:1,name:"Sender",email:"sender@example.invalid",role:"user"};
    const peer={id:2,name:"Recipient",email:"recipient@example.invalid",role:"user"};
    const target=location.pathname==="/group" ? {kind:"group"} : {kind:"dm",userId:2};
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}><ChatView
      me={me} members={[me,peer]} orgId={5} viewerScope={me.email} groupId={7} target={target}
      groupName="Team" prefs={DEFAULT_PREFS} onSeen={()=>{}} onPrefsChange={()=>{}} /></ChakraProvider>);
  ` },
  plugins: [{ name: "synthetic-transport", setup(b) {
    b.onResolve({filter:/^\.\/crypto$/}, () => ({path:"crypto",namespace:"fixture"}));
    b.onLoad({filter:/.*/,namespace:"fixture"}, () => ({resolveDir:resolve(root,"src"),contents:`
      export * from "./crypto.ts";
      const state = globalThis.fixture = {writes:0, reads:0, selected:false, failRead:false, mode:"malformed"};
      function snapshot() {return {reactions:[{emoji:"👍",count:state.selected?2:1,mine:state.selected}],reaction_overflow:0,reaction_next_offset:null}}
      export async function encFetch(path,opts) {
        if(path==="/api/reaction" && opts.method==="POST") {
          state.writes++;
          state.selected=!state.selected;
          state.failRead=true;
          // Real API adapter sees a missing success acknowledgment, or its
          // positive acknowledgement followed by a failed conversation read.
          return state.mode==="malformed" ? {} : {ok:true};
        }
        if(path==="/api/reaction/page" && opts.method==="POST") return snapshot();
        if((path.startsWith("/api/chat?")||path.startsWith("/api/dm?")) && opts.method==="GET") {
          state.reads++;
          if(state.failRead) throw new Error("fixture offline");
          return {messages:[{id:1,author:"Recipient",email:"recipient@example.invalid",body:"Fixture message",created_at:100,...snapshot()}]};
        }
        throw new Error("Unexpected encrypted call");
      }
    `}));
  }}],
});
const browser = await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM
  ? {executablePath:process.env.CORTEX_TEST_CHROMIUM} : {})});
try {
  for (const mode of ["malformed","confirmed"]) {
    const page = await browser.newPage({viewport:{width:mode==="malformed"?390:1280,height:800},serviceWorkers:"block"});
    try {
      const url="https://chat.example.invalid/"+(mode==="malformed"?"group":"dm");
      const unexpected=[], errors=[];
      page.on("pageerror",e=>errors.push(e.message));
      await page.routeWebSocket("**/*",socket=>socket.close());
      await page.route("**/*",route=>{
        const req=route.request();
        if(req.isNavigationRequest() && req.url()===url) return route.fulfill({
          contentType:"text/html", body:'<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>'});
        if(req.method()==="GET"&&req.url()==="https://chat.example.invalid/api/presence?org=5")
          return route.fulfill({json:{presence:[]}});
        unexpected.push(req.url()); return route.abort();
      });
      await page.goto(url);
      await page.addScriptTag({content:bundle.outputFiles[0].text});
      await page.evaluate(mode=>{globalThis.fixture.mode=mode},mode);
      const row=page.locator('[data-chat-row="1"]');
      const emoji=row.getByRole("button",{name:"👍 1 reactions"});
      await emoji.waitFor();
      await emoji.click();
      const review=page.getByRole("button",{name:"Review reactions",exact:true});
      await review.waitFor();
      assert.equal(await emoji.isDisabled(),true);
      await row.getByRole("button",{name:"Message actions for message 1",exact:true}).click();
      const menu=page.getByRole("menu");
      assert.equal(await menu.getByRole("menuitem",{name:"React with 👍",exact:true}).isDisabled(),true);
      await page.keyboard.press("Escape");await menu.waitFor({state:"hidden"});
      assert.equal(await page.evaluate(()=>globalThis.fixture.writes),1);
      // Failed refresh never sends a mutation or unlocks the controls.
      await review.click();
      await page.getByText("Couldn't refresh reactions.",{exact:false}).waitFor();
      assert.equal(await emoji.isDisabled(),true);
      assert.equal(await page.evaluate(()=>globalThis.fixture.writes),1);
      await page.evaluate(()=>{globalThis.fixture.failRead=false});
      await review.click();
      const current=row.getByRole("button",{name:"👍 2 reactions"});
      await current.waitFor();
      await page.waitForFunction(()=>!document.querySelector('[aria-label="👍 2 reactions"]').disabled);
      assert.equal(await current.getAttribute("aria-pressed"),"true");
      assert.equal(await page.evaluate(()=>globalThis.fixture.writes),1);
      // A new deliberate quick reaction from the contextual menu is
      // allowed, not an automatic retry.
      await row.getByRole("button",{name:"Message actions for message 1",exact:true}).click();
      await menu.getByRole("menuitem",{name:"React with 👍",exact:true}).click();
      await review.waitFor();
      assert.equal(await page.evaluate(()=>globalThis.fixture.writes),2);
      assert.deepEqual(unexpected,[]); assert.deepEqual(errors,[]);
    } finally {await page.close();}
  }
  console.log("PASS: mounted group and DM reaction review, malformed ACK and refresh failure; no replay.");
} finally {await browser.close();}
