// Optional mounted regression: NODE_PATH=<app and test modules> node scripts/chat-composer-budget-browser.mjs
// Requires esbuild, Playwright and local Chromium; synthetic transport only.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url);
const { build }=require("esbuild");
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
    const drafts=new ChatDraftBank(),context={viewer:me.email,orgId:5,account:me.email};
    globalThis.fixture.draftPresent=target=>drafts.presence.has(context,target);
    drafts.reconcile(context,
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
      const state=globalThis.fixture={writes:[],denyGroup:false};
      export async function encFetch(path,opts){
        const group=path.startsWith("/api/chat?");
        if((group||path.startsWith("/api/dm?"))&&opts.method==="GET"){
          if(group&&state.denyGroup)throw Object.assign(new Error("scope revoked"),{status:403});
          return {messages:[{id:1,author:"Recipient",email:"recipient@example.invalid",body:"Existing fixture",created_at:100,reactions:[]}]};
        }
        if((group||path.startsWith("/api/dm?"))&&opts.method==="POST"){
          state.writes.push({path,body:opts.body.body});
          return {ok:true};
        }
        throw new Error("Unexpected encrypted request");
      }
    `}));
  }}],
});
if(process.argv.includes("--bundle-only")){
  console.log("PASS: bundled actual composer and draft marker fixture");
}else{
const { chromium }=(()=>{try{return require("playwright")}catch{return require("playwright-core")}})();
const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM
  ? {executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
try {
  for(const width of [390,1280]){
    const page=await browser.newPage({viewport:{width,height:800},serviceWorkers:"block"});
    try {
      const url="https://chat.example.invalid/",unexpected=[],errors=[],uploads=[];
      page.on("pageerror",e=>errors.push(e.message));await page.routeWebSocket("**/*",s=>s.close());
      await page.route("**/*",route=>{
        const req=route.request(),path=new URL(req.url()).pathname;
        if(req.isNavigationRequest()&&req.url()===url)return route.fulfill({contentType:"text/html",
          body:'<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>'});
        if(req.method()==="GET"&&req.url()==="https://chat.example.invalid/api/presence?org=5")return route.fulfill({json:{presence:[]}});
        if(req.method()==="POST"&&(path==="/api/chat/typing"||path==="/api/dm/typing"))return route.fulfill({json:{ok:true}});
        if(req.method()==="POST"&&path==="/api/chat-image"){
          uploads.push(req.url());return route.fulfill({json:{id:11,url:"/api/chat-image/11"}});
        }
        unexpected.push(req.url());return route.abort();
      });
      await page.goto(url);await page.addScriptTag({content:bundle.outputFiles[0].text});
      const composer=page.locator("textarea"),send=page.getByRole("button",{name:"Send message",exact:true});
      const group=page.getByRole("button",{name:"Open group fixture"}),dm=page.getByRole("button",{name:"Open DM fixture"});
      await send.waitFor();await page.locator('[data-chat-row="1"]').waitFor();
      const name="résumé.txt",markdown=`[${name}](/api/chat-image/11)`;
      const refBytes=new TextEncoder().encode(markdown).length;
      const ordinary="a".repeat(8000-refBytes);
      const hasGroupDraft=()=>page.evaluate(()=>fixture.draftPresent({kind:"group",id:7}));
      const hasDmDraft=()=>page.evaluate(()=>fixture.draftPresent({kind:"dm",id:2}));
      await composer.fill(ordinary);
      assert.equal(await hasGroupDraft(),true);
      assert.equal(await hasDmDraft(),false);
      assert.equal(await send.isDisabled(),false);
      await page.locator('input[type="file"]').setInputFiles({name,mimeType:"text/plain",buffer:Buffer.from("fixture")});
      await page.getByText("Shorten the message or remove an attachment reference before sending.",{exact:true}).waitFor();
      const description=await composer.getAttribute("aria-describedby");
      assert.ok(description);
      const count=await page.locator(`[id="${description.split(" ")[0]}"]`).textContent();
      assert.match(count,/8,001\s*\/\s*8,000 UTF-8 bytes \(including attachment links\)/);
      assert.equal(await composer.getAttribute("aria-invalid"),"true");
      assert.equal(await send.isDisabled(),true);
      await composer.press("Enter");
      assert.equal(await page.evaluate(()=>globalThis.fixture.writes.length),0);
      assert.equal(await composer.inputValue(),ordinary);
      // Scope switch retains only the ordinary text, not the staged file.
      await dm.click();await page.waitForFunction(()=>document.querySelector("textarea")?.value==="");
      assert.equal(await hasGroupDraft(),true);assert.equal(await hasDmDraft(),false);
      await group.click();await page.waitForFunction(expected=>document.querySelector("textarea")?.value===expected,ordinary);
      assert.equal(await send.isDisabled(),false);
      assert.equal(await page.getByText(name,{exact:true}).count(),0);
      assert.equal(uploads.length,1);
      await composer.fill("\u0085\u00a0");assert.equal(await send.isDisabled(),true);
      await composer.press("Enter");assert.equal(await page.evaluate(()=>globalThis.fixture.writes.length),0);
      const unicode="🧪".repeat(2000);
      await composer.fill(unicode+"🧪");assert.equal(await send.isDisabled(),true);
      assert.equal(await hasGroupDraft(),false,"Oversized text is not retained");
      await composer.fill(unicode);assert.equal(await send.isDisabled(),false);
      assert.equal(await hasGroupDraft(),true);
      await send.click();await page.waitForFunction(()=>globalThis.fixture.writes.length===1);
      assert.equal(await hasGroupDraft(),false,"Deliberate send clears the retained draft");
      assert.deepEqual(await page.evaluate(()=>globalThis.fixture.writes),[{path:"/api/chat?group_id=7",body:unicode}]);
      await page.waitForFunction(()=>document.querySelector("textarea")?.value==="");
      // The smaller reply wire budget also blocks an excessive escaped body.
      await page.getByRole("button",{name:"Message actions for message 1",exact:true}).click();
      await page.getByRole("menuitem",{name:"Reply to message 1",exact:true}).click();
      await composer.fill("\u0001".repeat(8000));
      await page.getByText("This reply is too large after JSON escaping.",{exact:false}).waitFor();
      assert.equal(await page.getByRole("button",{name:"Send reply",exact:true}).isDisabled(),true);
      await composer.press("Enter");assert.equal(await page.evaluate(()=>globalThis.fixture.writes.length),1);
      await page.getByRole("button",{name:"Cancel reply",exact:true}).click();
      await composer.fill("Discard fixture text");
      assert.equal(await hasGroupDraft(),true);
      await page.getByRole("button",{name:"Discard text draft",exact:true}).click();
      assert.equal(await hasGroupDraft(),false);
      assert.equal(await composer.inputValue(),"");
      await composer.fill("Scope-specific private draft");
      assert.equal(await hasGroupDraft(),true);
      await dm.click();await page.waitForFunction(()=>document.querySelector("textarea")?.value==="");
      await page.evaluate(()=>{globalThis.fixture.denyGroup=true});
      await group.click();await page.getByText("This conversation is unavailable.",{exact:true}).waitFor();
      assert.equal(await hasGroupDraft(),false,"Observed access denial clears the private marker");
      await page.evaluate(()=>{globalThis.fixture.denyGroup=false});
      await page.getByRole("button",{name:"Try again",exact:true}).click();
      await page.locator('[data-chat-row="1"]').waitFor();
      assert.equal(await composer.inputValue(),"");
      assert.equal(await page.evaluate(()=>globalThis.fixture.writes.length),1);
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
    } finally {await page.close();}
  }
  console.log("PASS: mounted byte budget, uploaded attachment reference, blocked Enter, scoped draft recovery/revocation, exact Unicode send and reply wire limit.");
} finally {await browser.close();}
}
