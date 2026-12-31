// Optional mounted regression: NODE_PATH=<app and test modules> node scripts/chat-composer-emoji-browser.mjs
// Requires esbuild, Playwright and local Chromium; synthetic transport only.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url);
const { build }=require("esbuild");
const { chromium }=(()=>{try{return require("playwright")}catch{return require("playwright-core")}})();
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const bundle=await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"'},
  stdin:{resolveDir:root,loader:"jsx",contents:`
    import React,{useState} from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import theme from "./src/theme";
    import ChatView,{DEFAULT_PREFS} from "./src/ChatView";
    import {ChatDraftBank} from "./src/chatDraftBank";
    const me={id:1,name:"Sender",email:"sender@example.invalid",role:"user"};
    const peer={id:2,name:"Recipient",email:"recipient@example.invalid",role:"user"};
    const drafts=new ChatDraftBank();
    drafts.reconcile({viewer:me.email,orgId:5,account:me.email},
      t=>(t.kind==="group"&&t.id===7)||(t.kind==="dm"&&t.id===2));
    function Fixture(){
      const [group,setGroup]=useState(true);
      return <div style={{display:"flex",height:"100vh",flexDirection:"column"}}>
        <button onClick={()=>setGroup(true)}>Open group fixture</button><button onClick={()=>setGroup(false)}>Open DM fixture</button>
        <ChatView draftBank={drafts} me={me} members={[me,peer]} orgId={5} viewerScope={me.email}
          groupId={7} target={group?{kind:"group"}:{kind:"dm",userId:2}}
          groupName="Team" prefs={DEFAULT_PREFS} onSeen={()=>{}} onPrefsChange={()=>{}}/>
      </div>;
    }
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}><Fixture/></ChakraProvider>);
  `},
  plugins:[{name:"synthetic-message-transport",setup(b){
    b.onResolve({filter:/^\.\/crypto$/},()=>({path:"crypto",namespace:"fixture"}));
    b.onLoad({filter:/.*/,namespace:"fixture"},()=>({resolveDir:resolve(root,"src"),contents:`
      export * from "./crypto.ts";
      const state=globalThis.fixture={writes:[]};
      export async function encFetch(path,opts){
        const group=path.startsWith("/api/chat?");
        if((group||path.startsWith("/api/dm?"))&&opts.method==="GET"){
          return {messages:[{id:1,author:"Recipient",email:"recipient@example.invalid",body:"Existing fixture",created_at:100,reactions:[]},
              {id:2,author:"Sender",email:"sender@example.invalid",body:"Own fixture",created_at:101,reactions:[]}]};
        }
        if(opts.method==="POST"||opts.method==="PATCH"){
          state.writes.push({path,body:opts.body.body});
          return {ok:true};
        }
        throw new Error("Unexpected encrypted request");
      }
    `}));
  }}],
});
const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM
  ? {executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
try {
  for(const width of [390,1280]){
    const page=await browser.newPage({viewport:{width,height:800},serviceWorkers:"block"});
    try {
      const url="https://chat.example.invalid/",unexpected=[],errors=[];
      page.on("pageerror",e=>errors.push(e.message));await page.routeWebSocket("**/*",s=>s.close());
      await page.route("**/*",route=>{
        const req=route.request(),path=new URL(req.url()).pathname;
        if(req.isNavigationRequest()&&req.url()===url)return route.fulfill({contentType:"text/html",
          body:'<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>'});
        if(req.method()==="GET"&&req.url()==="https://chat.example.invalid/api/presence?org=5")return route.fulfill({json:{presence:[]}});
        if(req.method()==="POST"&&(path==="/api/chat/typing"||path==="/api/dm/typing"))return route.fulfill({json:{ok:true}});
        unexpected.push(req.url());return route.abort();
      });
      await page.goto(url);await page.addScriptTag({content:bundle.outputFiles[0].text});
      const composer=page.locator("textarea"),send=page.getByRole("button",{name:"Send message",exact:true});
      const group=page.getByRole("button",{name:"Open group fixture"}),dm=page.getByRole("button",{name:"Open DM fixture"});
      await send.waitFor();await page.locator('[data-chat-row="1"]').waitFor();
      const picker=page.getByRole("button",{name:"Insert emoji",exact:true});
      const menu=page.getByRole("menu");
      const first=menu.getByRole("menuitem",{name:"Grinning face",exact:true});
      const second=menu.getByRole("menuitem",{name:"Face with tears of joy",exact:true});
      async function select(start,end=start) {
        await composer.focus();
        await composer.evaluate((el,[start,end])=>el.setSelectionRange(start,end),[start,end]);
      }
      async function waitCaret(value,caret) {
        await page.waitForFunction(({value,caret})=>{
          const el=document.querySelector("textarea");
          return el?.value===value&&document.activeElement===el&&el.selectionStart===caret&&el.selectionEnd===caret;
        },{value,caret});
      }
      async function assertPickerClosed(){
        // Keep the original all-menu hidden assertion. Also inspect the exact
        // controlled node: an empty or aria-hidden but laid-out Motion menu
        // must not remain hit-testable or contain keyboard focus.
        await menu.waitFor({state:"hidden"});
        const id=await picker.getAttribute("aria-controls");
        assert.ok(id);
        await page.waitForFunction(id=>{
          const trigger=document.querySelector('button[aria-label="Insert emoji"]');
          const exact=document.getElementById(id);
          return trigger?.getAttribute("aria-controls")===id&&trigger.getAttribute("aria-expanded")==="false"&&
            !!exact&&exact.getAttribute("aria-hidden")==="true"&&getComputedStyle(exact).display==="none"&&
            exact.getClientRects().length===0&&!exact.contains(document.activeElement)&&
            Array.from(exact.querySelectorAll("button,[tabindex]")).every(el=>el.getClientRects().length===0);
        },id);
      }
      async function mousePick(name){
        await picker.click();
        await menu.getByRole("menuitem",{name,exact:true}).click();
        await assertPickerClosed();
      }
      // Native selection, real mouse activation and exact UTF-16 caret.
      await composer.fill("left🧪right");await select(6);
      await mousePick("Red heart");await waitCaret("left🧪❤️right",8);
      assert.equal(await page.evaluate(()=>globalThis.fixture.writes.length),0);

      // Keyboard selection of the next registered menu item replaces text.
      // Leave the pointer outside the popover to test native keyboard
      // navigation independently of Chakra's mouse-hover focus behavior.
      await page.mouse.move(2,2);
      await select(8,13);await composer.press("Shift+Tab");
      assert.ok(await picker.evaluate(el=>document.activeElement===el));
      await picker.press("ArrowDown");await first.waitFor();
      await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Grinning face");
      await first.press("ArrowDown");
      await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Face with tears of joy");
      await second.press("Enter");await assertPickerClosed();
      await waitCaret("left🧪❤️😂",10);
      // Replacing a selected emoji with itself still collapses the caret.
      await select(8,10);await mousePick("Face with tears of joy");
      await waitCaret("left🧪❤️😂",10);

      // Escape closes the menu without modifying the draft or submitting.
      await page.mouse.move(2,2);
      await select(1,3);await composer.press("Shift+Tab");await picker.press("ArrowDown");
      await first.waitFor();await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Grinning face");
      await first.press("Escape");await assertPickerClosed();
      await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Insert emoji");
      assert.equal(await composer.inputValue(),"left🧪❤️😂");
      assert.deepEqual(await composer.evaluate(el=>[el.selectionStart,el.selectionEnd]),[1,3]);

      // Group navigation discards the old picker snapshot, preserves only
      // the ordinary scoped draft, and never transfers selection to the DM.
      await picker.click();await first.waitFor();await dm.click();
      await page.waitForFunction(()=>document.querySelector("textarea")?.value==="");
      await menu.waitFor({state:"hidden"});
      await composer.fill("DM");await select(0);await mousePick("Sparkles");await waitCaret("✨DM",1);
      await group.click();await page.waitForFunction(()=>document.querySelector("textarea")?.value==="left🧪❤️😂");
      assert.equal(await page.evaluate(()=>globalThis.fixture.writes.length),0);

      // Reply and edit stay in their current modes; insertion doesn't send.
      await page.getByRole("button",{name:"Message actions for message 1",exact:true}).click();
      await page.getByRole("menuitem",{name:"Reply to message 1",exact:true}).click();
      await composer.fill("a🧪b");await select(1,3);await mousePick("Thumbs up");await waitCaret("a👍b",3);
      await page.getByRole("button",{name:"Send reply",exact:true}).waitFor();
      await page.getByRole("button",{name:"Cancel reply",exact:true}).click();
      await composer.fill("Separate ordinary draft");
      await page.getByRole("button",{name:"Message actions for message 2",exact:true}).click();
      await page.getByRole("menuitem",{name:"Edit message",exact:true}).click();
      assert.equal(await composer.inputValue(),"Own fixture");
      await select(0,3);await mousePick("Sparkles");await waitCaret("✨ fixture",1);
      await page.getByRole("button",{name:"Save edit",exact:true}).waitFor();
      await page.getByRole("button",{name:"Cancel edit",exact:true}).click();
      assert.equal(await composer.inputValue(),"Separate ordinary draft");

      // The unchanged UTF-8 message budget blocks sent text after insertion.
      const near="a".repeat(7999);await composer.fill(near);await select(near.length);
      await mousePick("Fire");await waitCaret(near+"🔥",8001);
      assert.equal(await composer.getAttribute("aria-invalid"),"true");
      assert.equal(await send.isDisabled(),true);
      await composer.press("Enter");
      assert.equal(await page.evaluate(()=>globalThis.fixture.writes.length),0);
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
    } finally {await page.close();}
  }
  console.log("PASS: actual composer mouse and keyboard emoji selection/caret, Escape, Unicode replacement, scope navigation, reply/edit modes and byte guard without any send.");
} finally {await browser.close();}
