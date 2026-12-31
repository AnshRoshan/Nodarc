// Mounted regression with actual ConversationSearch and ChatSearchController.
// Synthetic authorized snapshots only; no network or real accounts.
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
    import React,{useEffect,useState} from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider,Button} from "@chakra-ui/react";
    import theme from "./src/theme";
    import ConversationSearch from "./src/ConversationSearch";
    import {ChatSearchController} from "./src/chatSearchController";
    const calls=globalThis.fixture={search:[],contexts:[],closed:0};
    const row=(id,author,iso)=>({id,author,created_at:Date.parse(iso)/1000,edited_at:null,
      excerpt:"literal match #"+id,excerpt_before:false,excerpt_after:false});
    const pages={
      newest:{results:[row(905,"Alex","2024-03-11T03:59:59Z"),row(904,"Bob","2024-03-10T05:00:00Z"),
        row(903,"Alex","2024-03-10T04:59:59Z"),row(902,"Former member","2024-03-09T15:00:00Z"),
        row(901,"","2024-03-08T15:00:00Z")],searched_messages:300,has_more:true,next_before_id:600},
      empty:{results:[],searched_messages:300,has_more:true,next_before_id:300},
      older:{results:[row(250,"Alex","2024-03-11T05:00:00Z")],searched_messages:100,has_more:false,next_before_id:null}
    };
    function App(){
      const [open,setOpen]=useState(true),[view,setView]=useState(null),[context,setContext]=useState(null);
      const [controller]=useState(()=>new ChatSearchController({
        viewer:"synthetic",orgId:1,target:{kind:"group",id:7},signal:new AbortController().signal,isCurrent:()=>true
      },async(query,before,limit)=>{
        calls.search.push({query,before,limit});
        return query==="new literal" ? {results:[row(7,"Bob","2024-03-08T12:00:00Z")],searched_messages:1,has_more:false,next_before_id:null}
          : before===null ? pages.newest : before===600 ? pages.empty : pages.older;
      },setView));
      useEffect(()=>()=>controller.dispose(),[controller]);
      const closeContext=()=>{calls.closed++;setContext(null)};
      return open?<ConversationSearch view={view} context={context}
        submit={q=>void controller.submit(q)} older={()=>void controller.continueOlder()}
        openContext={id=>{calls.contexts.push(id);setContext({status:"ready",hit:id,rows:[{id,author:"Alex",body:"Synthetic context",shortened:false}]})}}
        closeContext={closeContext} close={()=>{controller.clear();closeContext();setOpen(false)}}/>
        :<Button onClick={()=>setOpen(true)}>Reopen search</Button>;
    }
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}><App/></ChakraProvider>);
  `},
});
if(process.argv.includes("--bundle-only")){
  console.log("PASS: bundled mounted search filter fixture");
}else{
const {chromium}=(()=>{try{return require("playwright")}catch{return require("playwright-core")}})();
const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM
  ?{executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
try{
  for(const width of [390,1280]){
    const context=await browser.newContext({viewport:{width,height:800},timezoneId:"America/New_York",serviceWorkers:"block"});
    try{
      const page=await context.newPage(), url="https://search-fixture.example.invalid/", errors=[], unexpected=[];
      page.on("pageerror",e=>errors.push(e.message));
      await page.routeWebSocket("**/*",s=>{unexpected.push(s.url());s.close()});
      await page.route("**/*",r=>r.request().isNavigationRequest()&&r.request().url()===url
        ?r.fulfill({contentType:"text/html",body:'<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>'})
        :(unexpected.push(r.request().url()),r.abort()));
      await page.goto(url);
      await page.addScriptTag({content:bundle.outputFiles[0].text});
      const dialog=page.getByRole("dialog",{name:"Search this conversation"});
      const words=dialog.getByLabel("Words to find"), search=dialog.getByRole("button",{name:"Search",exact:true});
      const count=(n,total,scanned)=>dialog.getByText(`${n} of ${total} fetched ${total===1?"match":"matches"} · ${scanned} ${scanned===1?"message":"messages"} searched.`,{exact:false}).waitFor();
      const matches=dialog.getByRole("list",{name:"Search matches"});
      const hit=(id)=>matches.getByText("literal match #"+id,{exact:true});
      const requests=()=>page.evaluate(()=>globalThis.fixture.search);
      const older=dialog.getByRole("button",{name:"Search older messages",exact:true});
      await words.fill("  literal %_  ");await search.click();await count(5,5,300);
      assert.equal(await matches.locator("time").count(),5);
      assert.equal(await matches.locator("time").first().getAttribute("datetime"),"2024-03-11T03:59:59.000Z");
      await dialog.getByRole("button",{name:/Filter fetched matches/}).click();
      const sender=dialog.getByLabel("Sender label"),from=dialog.getByLabel("From date"),through=dialog.getByLabel("Through date");
      assert.deepEqual(new Set(await sender.locator("option").allTextContents()),new Set(["Any sender","Alex","Bob","Former member","Member"]));
      await sender.selectOption("Alex");await count(2,5,300);
      await from.fill("2024-03-10");await through.fill("2024-03-10");await count(1,5,300);
      await hit(905).waitFor();assert.equal(await hit(903).count(),0);
      await matches.getByRole("button",{name:"View context for match #905"}).click();
      await matches.getByText("Synthetic context").waitFor();
      await through.fill("2024-03-09");
      await dialog.getByText("The start date must be on or before the end date.",{exact:true}).waitFor();
      assert.equal(await dialog.getByText("Synthetic context").count(),0);
      await through.fill("2024-03-11");await from.fill("2024-03-11");
      await count(0,5,300);
      await dialog.getByText("No fetched matches fit these filters.",{exact:true}).waitFor();
      assert.deepEqual(await requests(),[{query:"literal %_",before:null,limit:20}]);
      await older.click();await count(0,5,600);
      assert.equal(await older.isEnabled(),true);
      await older.click();await count(1,6,700);await hit(250).waitFor();
      assert.equal(await older.count(),0);
      assert.deepEqual(await requests(),[
        {query:"literal %_",before:null,limit:20},{query:"literal %_",before:600,limit:20},{query:"literal %_",before:300,limit:20}
      ]);
      await dialog.getByRole("button",{name:"Clear filters",exact:true}).click();await count(6,6,700);
      await sender.selectOption("Alex");await count(3,6,700);
      await words.fill("new literal");await search.click();await count(1,1,1);
      assert.equal(await sender.inputValue(),"");
      assert.equal(await from.inputValue(),"");assert.equal(await through.inputValue(),"");
      assert.equal((await requests()).length,4);
      await page.keyboard.press("Escape");await dialog.waitFor({state:"hidden"});
      await page.getByRole("button",{name:"Reopen search",exact:true}).click();
      await dialog.waitFor();assert.equal(await dialog.getByLabel("Words to find").inputValue(),"");
      assert.equal(await dialog.getByRole("button",{name:/Filter fetched matches/}).count(),0);
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
      console.log("PASS: scoped fetched search filters, timestamp, context dismissal and stable candidate paging",width);
    }finally{await context.close();}
  }
}finally{await browser.close();}
}
