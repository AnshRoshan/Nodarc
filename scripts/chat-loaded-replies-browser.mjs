// Actual mounted ChatView, loaded-only reply branches. Synthetic transport only.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url);
const {build}=require("esbuild");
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
    const me={id:1,name:"Sender",email:"sender@example.invalid",role:"user"};
    const peer={id:2,name:"Recipient",email:"recipient@example.invalid",role:"user"};
    const seen=id=>globalThis.fixture.seen.push(id);
    function Fixture(){
      const [group,setGroup]=useState(true);
      globalThis.switchFixture=setGroup;
      return <div style={{display:"flex",height:"100vh",flexDirection:"column"}}><ChatView
        me={me} members={[me,peer]} orgId={5} viewerScope={me.email} groupId={7}
        target={group?{kind:"group"}:{kind:"dm",userId:2}} groupName="Team" prefs={DEFAULT_PREFS}
        onSeen={seen} onPrefsChange={()=>{}}/></div>;
    }
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}><Fixture/></ChakraProvider>);
  `},
  plugins:[{name:"synthetic-reply-transport",setup(b){
    b.onResolve({filter:/^\.\/crypto$/},()=>({path:"crypto",namespace:"fixture"}));
    b.onLoad({filter:/.*/,namespace:"fixture"},()=>({resolveDir:resolve(root,"src"),contents:`
      export * from "./crypto.ts";
      const state=globalThis.fixture={unexpected:[],seen:[],removeBranch:false,newTail:false,longBranch:false,reads:0};
      const row=(id,reply_to=null)=>({id,reply_to,author:"Recipient",email:"recipient@example.invalid",
        body:"Synthetic private message "+id,created_at:1000+id,reactions:[]});
      export async function encFetch(path,opts){
        if(path.startsWith("/api/chat?")&&opts.method==="GET"){
          state.reads++;
          const branch=state.removeBranch?[row(11),row(12),row(13)]:[row(10),row(11,10),row(12,10),row(13,11)];
          return {messages:[...branch,row(14),row(15,2),row(16,999),row(17,17),row(20),row(21,20),
            ...(state.newTail?[row(22)]:[]),...(state.longBranch?Array.from({length:55},(_,i)=>row(200+i,i===0?null:199+i)):[])]};
        }
        if(path.startsWith("/api/dm?")&&opts.method==="GET")return {messages:[row(100),row(101,100),row(102)]};
        state.unexpected.push([path,opts.method]);throw new Error("Unexpected encrypted request");
      }
    `}));
  }}],
});
if(process.argv.includes("--bundle-only")){
  console.log("PASS: bundled actual ChatView loaded reply fixture");
}else{
const {chromium}=(()=>{try{return require("playwright")}catch{return require("playwright-core")}})();
const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM
  ?{executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
try{
  for(const width of [390,1280]){
    const context=await browser.newContext({viewport:{width,height:800},serviceWorkers:"block"});
    try{
      const page=await context.newPage(),url="https://chat.example.invalid/",unexpected=[],errors=[];
      page.on("pageerror",e=>errors.push(e.message));
      await page.routeWebSocket("**/*",s=>s.close());
      await page.route("**/*",route=>{
        const req=route.request();
        if(req.isNavigationRequest()&&req.url()===url)return route.fulfill({contentType:"text/html",
          body:'<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>'});
        if(req.method()==="GET"&&req.url()==="https://chat.example.invalid/api/presence?org=5")return route.fulfill({json:{presence:[]}});
        unexpected.push(req.url());return route.abort();
      });
      await page.goto(url);await page.addScriptTag({content:bundle.outputFiles[0].text});
      const row=id=>page.locator(`[data-chat-row="${id}"]`);
      const search=()=>page.getByRole("button",{name:"Search this conversation",exact:true});
      const dialog=page.getByRole("dialog",{name:"Search this conversation"});
      const disclosure=()=>dialog.getByRole("button",{name:"Replies in loaded messages",exact:true});
      const open=async()=>{await search().click();await disclosure().click()};
      const branches=dialog.getByRole("list",{name:"Loaded reply branches"});
      const branch=id=>branches.getByRole("button",{name:`Open loaded branch #${id}`,exact:true});
      const details=dialog.getByRole("list",{name:"Loaded branch messages"});
      const jump=id=>details.getByRole("button",{name:`Show loaded message #${id}`,exact:true});
      const focused=locator=>locator.evaluate(n=>document.activeElement===n);
      await row(21).waitFor();await open();
      assert.equal(await branches.getByRole("button").count(),2);
      await branch(10).waitFor();await branch(20).waitFor();
      assert.doesNotMatch(await branches.textContent(),/#14|#15|#16|#17|#2\b/);
      const seen=await page.evaluate(()=>fixture.seen.slice());
      await page.evaluate(()=>{fixture.newTail=true});
      await row(22).waitFor({state:"attached"});
      assert.deepEqual(await page.evaluate(()=>fixture.seen.slice()),seen,"Open search never marks newly loaded live tail seen");
      await branch(10).click();
      await dialog.getByRole("heading",{name:"Loaded branch #10",exact:true}).waitFor();
      assert.equal(await details.getByRole("button").count(),4);
      assert.match(await details.textContent(),/2 direct replies/);
      assert.match(await details.textContent(),/Reply to #11/);
      assert.doesNotMatch(await dialog.textContent(),/Synthetic private message|recipient@example/);
      for(const id of [10,11,12,13])await jump(id).waitFor();
      await jump(13).scrollIntoViewIfNeeded();
      const box=await jump(13).boundingBox();
      assert.ok(box.x>=-1&&box.x+box.width<=width+1&&box.y>=-1&&box.y+box.height<=801&&box.height>=(width<500?44:32));
      await page.keyboard.press("Escape");
      await branches.waitFor();assert.ok(await focused(branch(10)),"Escape restores branch opener");
      await branch(10).click();await jump(13).click();await dialog.waitFor({state:"hidden"});
      await page.waitForFunction(()=>document.activeElement?.getAttribute("data-chat-row")==="13");
      await open();await branch(10).click();
      await page.evaluate(()=>{fixture.removeBranch=true});
      await dialog.getByText("This branch is no longer available in the loaded view.",{exact:true}).waitFor({timeout:12000});
      assert.equal(await details.count(),0);
      await dialog.getByRole("button",{name:"Back to branches",exact:true}).click();
      await branches.waitFor();assert.equal(await branch(10).count(),0);
      assert.ok(await focused(disclosure()),"Removed branch restores fallback focus");
      const beforePage=await page.evaluate(()=>fixture.seen.slice());
      await page.evaluate(()=>{fixture.longBranch=true});await row(254).waitFor({state:"attached"});
      await branch(200).click();
      const previous=dialog.getByRole("button",{name:"Previous loaded reply page",exact:true});
      const next=dialog.getByRole("button",{name:"Next loaded reply page",exact:true});
      assert.equal(await details.getByRole("button").count(),50);
      assert.ok(await previous.isDisabled());await jump(249).waitFor();
      assert.equal(await jump(254).count(),0);
      await next.click();
      await dialog.getByText("Page 2 of 2",{exact:true}).waitFor();
      assert.equal(await details.getByRole("button").count(),5);
      assert.ok(await next.isDisabled());assert.match(await details.textContent(),/Reply to #249/);
      assert.ok(await focused(dialog.getByRole("heading",{name:"Loaded branch #200",exact:true})));
      await previous.click();await dialog.getByText("Page 1 of 2",{exact:true}).waitFor();
      assert.equal(await details.getByRole("button").count(),50);
      await next.click();await jump(254).waitFor();
      assert.deepEqual(await page.evaluate(()=>fixture.seen.slice()),beforePage,"Paging loaded replies does not mark new live messages seen");
      await jump(254).click();await dialog.waitFor({state:"hidden"});
      await page.waitForFunction(()=>document.activeElement?.getAttribute("data-chat-row")==="254");
      await open();await branch(200).click();await dialog.getByText("Page 1 of 2",{exact:true}).waitFor();
      await page.evaluate(()=>globalThis.switchFixture(false));await dialog.waitFor({state:"hidden"});await row(102).waitFor();
      await open();await branch(100).waitFor();
      assert.equal(await branches.getByRole("button").count(),1);
      await branch(100).click();assert.equal(await details.getByRole("button").count(),2);
      await jump(101).click();await dialog.waitFor({state:"hidden"});
      await page.waitForFunction(()=>document.activeElement?.getAttribute("data-chat-row")==="101");
      assert.deepEqual(await page.evaluate(()=>fixture.unexpected),[],"Navigation issued no history/search/write requests");
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
      console.log("PASS: actual loaded reply branches, bounded metadata, focus, stale removal and scope",width);
    }finally{await context.close();}
  }
}finally{await browser.close();}
}
