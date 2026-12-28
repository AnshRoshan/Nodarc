// Optional mounted regression: NODE_PATH=<app and test modules> node scripts/chat-reply-original-browser.mjs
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
      globalThis.switchFixture=setGroup;
      return <div style={{display:"flex",height:"100vh",flexDirection:"column"}}>
        <button onClick={()=>setGroup(true)}>Open group fixture</button><button onClick={()=>setGroup(false)}>Open DM fixture</button>
        <ChatView draftBank={drafts} me={me} members={[me,peer]} orgId={5} viewerScope={me.email}
          groupId={7} target={group?{kind:"group"}:{kind:"dm",userId:2}}
          groupName="Team" prefs={DEFAULT_PREFS} onSeen={id=>globalThis.fixture.seen.push(id)} onPrefsChange={()=>{}}/>
      </div>;
    }
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}><Fixture/></ChakraProvider>);
  `},
  plugins:[{name:"synthetic-message-transport",setup(b){
    b.onResolve({filter:/^\.\/crypto$/},()=>({path:"crypto",namespace:"fixture"}));
    b.onLoad({filter:/.*/,namespace:"fixture"},()=>({resolveDir:resolve(root,"src"),contents:`
      export * from "./crypto.ts";
      const state=globalThis.fixture={writes:[],history:[],seen:[],removeReply:false, deferred:false,complete:null,signal:null, newTail:false};
      const row=(id,body,reply_to=null)=>({id,author:"Recipient",email:"recipient@example.invalid",body,created_at:id,reactions:[],reply_to});
      const original=()=>({messages:[row(11,"Earlier plain message"),row(12,"Original [inert link](https://example.invalid/) ![inert image](/api/chat-image/9)")]});
      export async function encFetch(path,opts){
        const group=path.startsWith("/api/chat?");
        if((group||path.startsWith("/api/dm?"))&&opts.method==="GET"){
          // Realistic 300-row recent window; message #12 is legitimately
          // outside it, while #349 is still in the loaded conversation.
          const floor=state.newTail?52:51;
          const messages=Array.from({length:300},(_,i)=>{
            const id=floor+i;
            if(id===348)return row(348,"Missing parent reply",13);
            if(id===349)return row(349,"Older parent reply",state.removeReply?null:12);
            if(id===350)return row(350,"Loaded parent reply",349);
            return row(id,"Recent message "+id);
          });
          return {messages};
        }
        if(path.startsWith("/api/chat-history/")&&opts.method==="GET"){
          const url=new URL(path,"https://chat.example.invalid");
          if(!(opts.signal instanceof AbortSignal)||opts.signal.aborted)throw new Error("Missing active scope");
          state.history.push({path:url.pathname,before:url.searchParams.get("before_id"),limit:url.searchParams.get("limit"),org:url.searchParams.get("org")});
          if(state.deferred){
            state.signal=opts.signal;
            return new Promise(resolve=>{state.complete=()=>resolve(original())});
          }
          return url.searchParams.get("before_id")==="14"
            ? {messages:[row(11,"Neighbor must not be displayed"),row(12,"Unrelated must not be displayed")]}
            : original();
        }
        if(opts.method==="POST"||opts.method==="PATCH")state.writes.push(path);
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
        unexpected.push(req.url());return route.abort();
      });
      await page.goto(url);await page.addScriptTag({content:bundle.outputFiles[0].text});
      const dialog=page.getByRole("dialog",{name:"Original message",exact:true});
      const original=page.getByRole("button",{name:"View original message #12",exact:true});
      const missing=page.getByRole("button",{name:"View original message #13",exact:true});
      const loaded=page.getByRole("button",{name:"Reply to message #349",exact:true});
      const history=()=>page.evaluate(()=>globalThis.fixture.history);
      const seen=()=>page.evaluate(()=>globalThis.fixture.seen);
      const expectedOriginal="Original [inert link](https://example.invalid/) ![inert image](/api/chat-image/9)";
      await loaded.waitFor();await original.waitFor();
      assert.deepEqual(await history(),[],"no history/context fetch on rendering reply metadata");
      await loaded.click();
      assert.equal(await page.locator('[data-chat-row="349"]').evaluate(el=>el===document.activeElement),true);
      assert.deepEqual(await history(),[],"loaded parent still jumps without an extra read");
      assert.equal(await dialog.count(),0);
      // Explicit keyboard opening of an older native reply reference.
      await original.press("Enter");await dialog.waitFor();
      await dialog.getByText(expectedOriginal,{exact:true}).waitFor();
      assert.deepEqual(await history(),[{path:"/api/chat-history/groups/7",before:"13",limit:"10",org:null}]);
      const context=dialog.getByRole("list",{name:"Original message and preceding context",exact:true});
      assert.equal(await context.getByRole("listitem").count(),2);
      assert.equal(await context.getByRole("link").count(),0);
      assert.equal(await context.getByRole("img").count(),0);
      assert.equal(await page.locator('[data-chat-row="12"]').count(),0,"context must not join live/historical timeline");
      assert.ok((await seen()).every(id=>id!==11&&id!==12));
      const priorSeen=await seen();
      await page.evaluate(()=>{globalThis.fixture.newTail=true});
      await page.locator('[data-chat-row="351"]').waitFor({state:"attached"});
      assert.deepEqual(await seen(),priorSeen,"new live tail cannot be marked seen behind the context overlay");
      await dialog.getByRole("button",{name:"Close",exact:true}).press("Escape");
      await dialog.waitFor({state:"hidden"});
      await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="View original message #12");

      // Neighbor rows must not be displayed if the exact requested parent is absent.
      await missing.click();await dialog.getByText("The original message is no longer available.",{exact:true}).waitFor();
      assert.equal(await context.count(),0);
      assert.equal(await dialog.getByText("Neighbor must not be displayed",{exact:true}).count(),0);
      assert.deepEqual((await history())[1],{path:"/api/chat-history/groups/7",before:"14",limit:"10",org:null});
      await dialog.getByRole("button",{name:"Close",exact:true}).click();await dialog.waitFor({state:"hidden"});

      // A late response after explicit dismissal cannot reopen the overlay.
      await page.evaluate(()=>{const s=globalThis.fixture;s.deferred=true;s.complete=null;});
      await original.click();await page.waitForFunction(()=>!!globalThis.fixture.complete);
      await dialog.getByRole("button",{name:"Close",exact:true}).click();await dialog.waitFor({state:"hidden"});
      assert.equal(await page.evaluate(()=>globalThis.fixture.signal.aborted),true);
      await page.evaluate(()=>globalThis.fixture.complete());
      assert.equal(await dialog.count(),0);assert.equal(await page.getByText(expectedOriginal,{exact:true}).count(),0);

      // A fresh live snapshot removing the admitting reply metadata closes
      // the dialog before a stale bounded read can display anything.
      await page.evaluate(()=>{globalThis.fixture.complete=null;});
      await original.click();await page.waitForFunction(()=>!!globalThis.fixture.complete);
      await page.evaluate(()=>{globalThis.fixture.removeReply=true;});
      await original.waitFor({state:"detached"});await dialog.waitFor({state:"hidden"});
      assert.equal(await page.evaluate(()=>globalThis.fixture.signal.aborted),true);
      await page.evaluate(()=>globalThis.fixture.complete());
      assert.equal(await page.getByText(expectedOriginal,{exact:true}).count(),0);

      // Another room reached through the fixture parent cannot inherit the
      // earlier group request; a genuine new DM click uses its own path.
      await page.evaluate(()=>{const s=globalThis.fixture;s.removeReply=false;s.complete=null;});
      await original.waitFor();await original.click();await page.waitForFunction(()=>!!globalThis.fixture.complete);
      await page.evaluate(()=>globalThis.switchFixture(false));
      await dialog.waitFor({state:"hidden"});
      assert.equal(await page.evaluate(()=>globalThis.fixture.signal.aborted),true);
      await page.evaluate(()=>{globalThis.fixture.complete();globalThis.fixture.deferred=false;});
      await original.waitFor();assert.equal(await page.getByText(expectedOriginal,{exact:true}).count(),0);
      await original.click();await dialog.getByText(expectedOriginal,{exact:true}).waitFor();
      assert.deepEqual((await history()).at(-1),{path:"/api/chat-history/dms/2",before:"13",limit:"10",org:"5"});
      assert.equal(await page.locator('[data-chat-row="12"]').count(),0);
      assert.equal(await page.evaluate(()=>globalThis.fixture.writes.length),0);
      assert.equal((await history()).length,6);
      assert.ok((await seen()).every(id=>id!==11&&id!==12&&id!==13));
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
    } finally {await page.close();}
  }
  console.log("PASS: actual 300-message group/DM timeline, loaded-parent jump and bounded explicit older-original context; exact missing, cancellation/removal/navigation fences, focus and seen/read behavior.");
} finally {await browser.close();}
