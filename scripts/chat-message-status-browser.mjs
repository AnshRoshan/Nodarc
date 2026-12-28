// Mounted regression: NODE_PATH=<app and test modules> node scripts/chat-message-status-browser.mjs
// Needs esbuild, Playwright and local Chromium (optional CORTEX_TEST_CHROMIUM override).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const { chromium } = require("playwright");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundle = await build({
  absWorkingDir: root, bundle: true, write: false, jsx: "automatic", target: "es2022",
  nodePaths: [dirname(dirname(require.resolve("react/package.json")))],
  define: { "process.env.NODE_ENV": '"production"' },
  stdin: { resolveDir: root, loader: "jsx", contents: `
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import ChatView, {DEFAULT_PREFS} from "./src/ChatView";
    const me={id:1,name:"Sender",email:"sender@example.invalid",role:"user"};
    const peer={id:2,name:"Recipient",email:"recipient@example.invalid",role:"user"};
    const group=location.pathname==="/group";
    const target=group ? {kind:"group"} : {kind:"dm",userId:2};
    createRoot(document.getElementById("root")).render(<ChakraProvider><ChatView
      me={me} members={[me,peer]} orgId={5} viewerScope={me.email} groupId={7} target={target}
      groupName="Team" prefs={DEFAULT_PREFS} onSeen={()=>{}} onPrefsChange={()=>{}} /></ChakraProvider>);
  ` },
  plugins: [{ name:"synthetic-thread", setup(b) {
    b.onResolve({filter:/^\.\/api$/},()=>({path:"api",namespace:"fixture"}));
    b.onLoad({filter:/.*/,namespace:"fixture"},()=>({resolveDir:resolve(root,"src"),contents:`
      export * from "./api.ts";
      export const getDm=getThread, getGroupChat=getThread;
      async function getThread(){return {messages:["sender","recipient"].map((who,i)=>({
        id:i+1,author:who,email:who+"@example.invalid",body:"Message "+i,created_at:100+i,reactions:[]
      }))};}
    `}));
  } }],
});
const browser = await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM
  ? {executablePath:process.env.CORTEX_TEST_CHROMIUM} : {})});
try {
  let offlineTint;
  for (const kind of ["offline","online","group"]) {
    const page = await browser.newPage({serviceWorkers:"block"});
    try {
      const url = "https://chat.example.invalid/"+kind;
      const unexpected = [], errors = [];
      page.on("pageerror",e=>errors.push(e.message));
      await page.routeWebSocket("**/*",socket=>socket.close());
      await page.route("**/*",route=>{
        const req=route.request();
        if(req.url()===url && req.isNavigationRequest())return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
        if(req.method()==="GET" && req.url()==="https://chat.example.invalid/api/presence?org=5")
          return route.fulfill({json:{presence:[{id:2,last_seen:100,online:kind==="online"}]}});
        unexpected.push(req.url());return route.abort();
      });
      await page.goto(url);
      await page.addScriptTag({content:bundle.outputFiles[0].text});
      await page.locator('[data-chat-row="1"]').waitFor();
      if(kind!=="group")await page.getByText(kind==="online" ? "Active now" : /^Last seen /).waitFor();
      assert.equal(await page.locator('[data-chat-row] [aria-label="Read"]').count(),0,kind+" must not imply the recipient read the message");
      const sent=page.locator('[data-chat-row="1"]').getByRole("img",{name:"Sent",exact:true});
      assert.equal(await sent.count(),1);
      assert.equal(await sent.locator("svg").count(),1);
      const tint=await sent.evaluate(el=>getComputedStyle(el).color);
      if(kind==="offline")offlineTint=tint;
      if(kind==="online")assert.equal(tint,offlineTint,"presence must not change the sent icon color");
      assert.equal(await page.locator('[data-chat-row="2"] [aria-label="Sent"]').count(),0);
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
    } finally {await page.close();}
  }
  console.log("PASS: outgoing group and offline/online DM rows show only Sent; recipient presence stays separate.");
} finally {await browser.close();}
