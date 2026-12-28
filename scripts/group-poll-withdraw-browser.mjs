// Optional mounted synthetic regression: NODE_PATH=<app and test modules> node scripts/group-poll-withdraw-browser.mjs
// Requires esbuild, Playwright and local Chromium; no live server or account.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
const require=createRequire(import.meta.url);
const {build}=require("esbuild");
const {chromium}=(()=>{try{return require("playwright")}catch{return require("playwright-core")}})();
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
    const me={id:1,name:"Voter",email:"voter@example.invalid",role:"user"};
    const peer={id:2,name:"Creator",email:"creator@example.invalid",role:"user"};
    function Fixture(){
      const [group,setGroup]=useState(true);
      return <div style={{height:"100vh",display:"flex",flexDirection:"column"}}>
        <button onClick={()=>setGroup(true)}>Group fixture</button><button onClick={()=>setGroup(false)}>DM fixture</button>
        <ChatView me={me} members={[me,peer]} orgId={5} viewerScope={me.email}
          groupId={7} target={group?{kind:"group"}:{kind:"dm",userId:2}} groupMemberCount={2}
          groupName="Team" prefs={DEFAULT_PREFS} onSeen={()=>{}} onPrefsChange={()=>{}}/>
      </div>;
    }
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}><Fixture/></ChakraProvider>);
  `},
  plugins:[{name:"synthetic-poll-transport",setup(b){
    b.onResolve({filter:/^\.\/crypto$/},()=>({path:"crypto",namespace:"fixture"}));
    b.onLoad({filter:/.*/,namespace:"fixture"},()=>({resolveDir:resolve(root,"src"),contents:`
      export * from "./crypto.ts";
      const state=globalThis.fixture={choice:null,writes:[],reads:0,mode:"confirmed",complete:null,signal:null};
      export async function encFetch(path,opts){
        if(path.startsWith("/api/chat?")&&opts.method==="GET"){
          state.reads++;
          return {messages:[{id:1,author:"Creator",email:"creator@example.invalid",body:"Decide?",created_at:100,reactions:[],
            poll:{my_choice:state.choice,options:[{position:1,label:"Yes",votes:1+(state.choice===1?1:0)},{position:2,label:"No",votes:state.choice===2?1:0}]}}]};
        }
        if(path.startsWith("/api/dm?")&&opts.method==="GET")return {messages:[]};
        if(path==="/api/group-polls/7/1/vote"){
          if(opts.headers["x-cortex-poll-action"]!=="1"||!(opts.signal instanceof AbortSignal))throw new Error("Missing poll action or lifetime");
          state.writes.push({method:opts.method,body:opts.body??null});
          if(opts.method==="POST"){
            state.choice=opts.body.position;return {ok:true};
          }
          if(opts.method==="DELETE"){
            if(opts.body!==undefined)throw new Error("Withdrawal must not supply voter identity or payload");
            if(state.mode==="deferred"){
              state.signal=opts.signal;
              return new Promise(resolve=>{state.complete=()=>{state.choice=null;resolve({ok:true})}});
            }
            state.choice=null;
            return state.mode==="malformed"?{}:{ok:true};
          }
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
    try{
      const url="https://chat.example.invalid/",unexpected=[],errors=[];
      page.on("pageerror",e=>errors.push(e.message));await page.routeWebSocket("**/*",s=>s.close());
      await page.route("**/*",r=>{
        const req=r.request();
        if(req.isNavigationRequest()&&req.url()===url)return r.fulfill({contentType:"text/html",body:'<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>'});
        if(req.method()==="GET"&&req.url()==="https://chat.example.invalid/api/presence?org=5")return r.fulfill({json:{presence:[]}});
        unexpected.push(req.url());return r.abort();
      });
      await page.goto(url);await page.addScriptTag({content:bundle.outputFiles[0].text});
      const poll=page.getByRole("region",{name:"Group poll"});
      const yes=poll.getByRole("button",{name:/Yes/}),no=poll.getByRole("button",{name:/No/});
      const withdraw=poll.getByRole("button",{name:"Withdraw your vote",exact:true});
      await poll.waitFor();
      assert.equal(await withdraw.count(),0);
      await no.click();await withdraw.waitFor();
      assert.equal(await no.getAttribute("aria-pressed"),"true");
      assert.match(await poll.getByRole("status").textContent(),/2 votes/);
      await withdraw.click();await withdraw.waitFor({state:"detached"});
      assert.equal(await no.getAttribute("aria-pressed"),"false");
      assert.match(await poll.getByRole("status").textContent(),/1 vote/);
      assert.deepEqual(await page.evaluate(()=>globalThis.fixture.writes),[
        {method:"POST",body:{position:2}},{method:"DELETE",body:null}]);

      await yes.click();await withdraw.waitFor();
      await page.evaluate(()=>{globalThis.fixture.mode="malformed"});
      const before=await page.evaluate(()=>globalThis.fixture.reads);
      await withdraw.click();
      await page.getByText("Could not confirm vote withdrawal",{exact:true}).waitFor();
      await withdraw.waitFor({state:"detached"});
      assert.ok(await page.evaluate(()=>globalThis.fixture.reads)>before);
      assert.equal(await page.evaluate(()=>globalThis.fixture.writes.length),4);
      assert.equal(await yes.getAttribute("aria-pressed"),"false");
      // No compensating toggle/withdraw is replayed after an uncertain ACK.
      await no.click();await withdraw.waitFor();
      await page.evaluate(()=>{globalThis.fixture.mode="deferred"});
      await withdraw.click();
      await page.waitForFunction(()=>!!globalThis.fixture.complete);
      assert.equal(await withdraw.isDisabled(),true);
      await page.getByRole("button",{name:"DM fixture",exact:true}).click();
      await poll.waitFor({state:"detached"});
      assert.equal(await page.evaluate(()=>globalThis.fixture.signal.aborted),true);
      await page.evaluate(()=>globalThis.fixture.complete());
      await page.getByRole("button",{name:"Group fixture",exact:true}).click();
      await poll.waitFor();
      assert.equal(await withdraw.count(),0);
      assert.equal(await page.evaluate(()=>globalThis.fixture.writes.length),6);
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
    } finally{await page.close();}
  }
  console.log("PASS: actual PollCard vote/withdraw, malformed ACK triggers scoped read only, no replay, pending withdrawal aborted on navigation.");
}finally{await browser.close();}
