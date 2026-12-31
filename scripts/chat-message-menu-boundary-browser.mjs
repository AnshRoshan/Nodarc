// Mounted menu geometry at both ends and middle of a real scrollable ChatView; synthetic transport only.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertAvailableMessageMenuRoom, assertMessageMenuGeometry } from "./message-menu-browser-geometry.mjs";
const require=createRequire(import.meta.url);
const {build}=require("esbuild");
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const bundle=await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"'},
  stdin:{resolveDir:root,loader:"jsx",contents:`
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import theme from "./src/theme";
    import ChatView,{DEFAULT_PREFS} from "./src/ChatView";
    const me={id:1,name:"Sender",email:"sender@example.invalid",role:"user"};
    const peer={id:2,name:"Recipient",email:"recipient@example.invalid",role:"user"};
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}>
      <div style={{height:"100dvh",display:"flex",flexDirection:"column"}}>
        <ChatView me={me} members={[me,peer]} orgId={5} viewerScope={me.email} groupId={7} target={{kind:"group"}}
          groupName="Team" prefs={DEFAULT_PREFS} onSeen={()=>{}} onPrefsChange={()=>{}} />
      </div>
    </ChakraProvider>);
  `},
  plugins:[{name:"synthetic-menu-boundary-transport",setup(b){
    b.onResolve({filter:/^\.\/crypto$/},()=>({path:"crypto",namespace:"fixture"}));
    b.onLoad({filter:/.*/,namespace:"fixture"},()=>({resolveDir:resolve(root,"src"),contents:`
      export * from "./crypto.ts";
      const fixture=globalThis.fixture={writes:0,messages:Array.from({length:24},(_,i)=>({
        id:i+1,author:"Sender",email:"sender@example.invalid",body:"Synthetic conversation message "+(i+1),
        created_at:100+i*400,reactions:[] }))};
      export async function encFetch(path,opts){
        if(path.startsWith("/api/chat?")&&opts.method==="GET")return {messages:fixture.messages.map(row=>({...row}))};
        fixture.writes++;
        throw new Error("Unexpected encrypted mutation");
      }
    `}));
  }}],
});
if(process.argv.includes("--bundle-only")){
  console.log("PASS: bundled actual ChatView menu-boundary fixture");
}else{
  const {chromium}=(()=>{try{return require("playwright")}catch{return require("playwright-core")}})();
  const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM
    ? {executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
  try{
    for(const width of [320,390,1280]){
      const context=await browser.newContext({viewport:{width,height:800},hasTouch:width!==1280,serviceWorkers:"block"});
      try{
        const page=await context.newPage(),url="https://chat.example.invalid/",unexpected=[],errors=[];
        page.on("pageerror",error=>errors.push(error.message));await page.routeWebSocket("**/*",socket=>socket.close());
        await page.route("**/*",route=>{
          const req=route.request();
          if(req.isNavigationRequest()&&req.url()===url)return route.fulfill({contentType:"text/html",
            body:'<!doctype html><meta name="viewport" content="width=device-width"><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div>'});
          if(req.method()==="GET"&&req.url()==="https://chat.example.invalid/api/presence?org=5")return route.fulfill({json:{presence:[]}});
          unexpected.push(req.url());return route.abort();
        });
        await page.goto(url);await page.addScriptTag({content:bundle.outputFiles[0].text});
        const composer=page.locator("textarea");
        for(const id of [1,12,24]){
          const row=page.locator(`[data-chat-row="${id}"]`),more=row.getByRole("button",{name:`Message actions for message ${id}`,exact:true});
          const menu=page.getByRole("menu");
          await row.waitFor();await more.scrollIntoViewIfNeeded();
          await assertAvailableMessageMenuRoom(more);
          await more.click();await menu.waitFor();await assertMessageMenuGeometry(page,more);
          // Last action is still genuinely reachable even when the menu
          // internally scrolls. No activation or forced click is needed.
          const last=menu.getByRole("menuitem",{name:"Delete message",exact:true});
          await last.scrollIntoViewIfNeeded();
          assert.equal(await last.evaluate(element=>{
            const box=element.getBoundingClientRect(),hit=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);
            return hit===element||element.contains(hit);
          }),true);
          await assertMessageMenuGeometry(page,more);
          const menuId=await more.getAttribute("aria-controls");
          const closed=async()=>{
            await menu.waitFor({state:"hidden"});
            await page.waitForFunction(id=>{
              const exact=document.getElementById(id);
              return !!exact&&getComputedStyle(exact).display==="none"&&exact.getClientRects().length===0;
            },menuId);
            assert.equal(await more.getAttribute("aria-expanded"),"false");
          };
          // The same actual trigger remains reachable after scrolling to the
          // final action. Touch/click must dismiss without selecting an item.
          if(width===1280)await more.click();else await more.tap();
          await closed();
          // Preserve the distinct real outside-click dismissal path.
          if(width===1280)await more.click();else await more.tap();
          await menu.waitFor();await assertMessageMenuGeometry(page,more);
          await composer.click();await closed();
          assert.equal(await page.evaluate(()=>globalThis.fixture.writes),0);
        }
        assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
      }finally{await context.close();}
    }
    console.log("PASS: first/middle/last messages at 320/390/1280, menu inside timeline and clear of trigger, reachable last action, real same-trigger close and composer outside click.");
  }finally{await browser.close();}
}
