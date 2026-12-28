// Optional mounted synthetic regression: NODE_PATH=<app and test modules> node scripts/group-poll-results-browser.mjs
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
      const state=globalThis.fixture={choice:null,counts:[0,0],writes:[],reads:0};
      export async function encFetch(path,opts){
        if(path.startsWith("/api/chat?")&&opts.method==="GET"){
          state.reads++;
          return {messages:[{id:1,author:"Creator",email:"creator@example.invalid",body:"Decide?",created_at:100,reactions:[],
            poll:{my_choice:state.choice,options:[{position:1,label:"Yes",votes:state.counts[0]},{position:2,label:"No",votes:state.counts[1]}]}}]};
        }
        if(path.startsWith("/api/dm?")&&opts.method==="GET")return {messages:[]};
        if(path==="/api/group-polls/7/1/vote") state.writes.push(opts.method);
        throw new Error("Unexpected encrypted request");
      }
    `}));
  }}],
});
const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM
  ? {executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
try {
  for(const width of [390,1280]){
    const context=await browser.newContext({viewport:{width,height:800},serviceWorkers:"block"});
    const page=await context.newPage();
    try{
      const url="https://chat.example.invalid/",unexpected=[],errors=[];
      await context.grantPermissions(["clipboard-read","clipboard-write"],{origin:new URL(url).origin});
      page.on("pageerror",e=>errors.push(e.message));await page.routeWebSocket("**/*",s=>s.close());
      await page.route("**/*",r=>{
        const req=r.request();
        if(req.isNavigationRequest()&&req.url()===url)return r.fulfill({contentType:"text/html",body:'<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>'});
        if(req.method()==="GET"&&req.url()==="https://chat.example.invalid/api/presence?org=5")return r.fulfill({json:{presence:[]}});
        unexpected.push(req.url());return r.abort();
      });
      await page.goto(url);
      // A known clipboard marker detects any unauthorized automatic copying.
      await page.evaluate(()=>navigator.clipboard.writeText("untouched fixture"));
      await page.addScriptTag({content:bundle.outputFiles[0].text});
      const poll=page.getByRole("region",{name:"Group poll"});
      const yes=poll.getByRole("button",{name:/Yes/}),no=poll.getByRole("button",{name:/No/});
      const copy=poll.getByRole("button",{name:"Copy poll results",exact:true});
      await poll.waitFor();
      assert.match(await poll.getByRole("status").textContent(),/No votes yet/);
      assert.doesNotMatch(await yes.textContent(),/%|Leading|Tied/);
      assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),"untouched fixture");
      const share=async button=>button.evaluate(e=>{
        const track=e.querySelector('[aria-hidden="true"]');
        const fill=track.firstElementChild;
        return {fraction:fill.getBoundingClientRect().width/track.clientWidth, trackAria:track.getAttribute("aria-hidden")};
      });
      assert.equal((await share(yes)).fraction,0);
      await page.evaluate(()=>{Object.assign(globalThis.fixture,{choice:1,counts:[2,1]});});
      await yes.getByText("67%",{exact:true}).waitFor();
      assert.equal(await yes.getAttribute("aria-pressed"),"true");
      assert.match(await yes.textContent(),/Leading.*2 votes.*67%/);
      assert.match(await no.textContent(),/1 vote.*33%/);
      assert.match(await poll.getByRole("status").textContent(),/3 votes/);
      const proportion=await share(yes);
      assert.ok(Math.abs(proportion.fraction-2/3)<.03, JSON.stringify(proportion));
      assert.equal(proportion.trackAria,"true");
      assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),"untouched fixture");
      // An actual keyboard activation and native Chromium clipboard; the
      // screenshot fixture never contacts a live account or external page.
      await copy.focus();await copy.press("Enter");
      await page.getByText("Poll results copied",{exact:true}).waitFor();
      assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),
        "Poll: Decide?\n3 votes total (rounded shares)\n- Yes: 2 votes (67%) · Leading\n- No: 1 vote (33%)");
      await page.evaluate(()=>{Object.assign(globalThis.fixture,{choice:2,counts:[2,2]});});
      await yes.getByText("Tied for lead",{exact:true}).waitFor();
      assert.match(await no.textContent(),/Tied for lead.*50%/);
      assert.equal(await yes.getAttribute("aria-pressed"),"false");
      assert.equal(await no.getAttribute("aria-pressed"),"true");
      assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),
        "Poll: Decide?\n3 votes total (rounded shares)\n- Yes: 2 votes (67%) · Leading\n- No: 1 vote (33%)");
      await copy.click();
      await page.waitForFunction(async()=> (await navigator.clipboard.readText()).includes("4 votes total"));
      assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),
        "Poll: Decide?\n4 votes total (rounded shares)\n- Yes: 2 votes (50%) · Tied for lead\n- No: 2 votes (50%) · Tied for lead");
      assert.ok(await poll.evaluate(el=>el.scrollWidth<=el.clientWidth+1),"poll overflows its card");
      assert.equal(await page.evaluate(()=>globalThis.fixture.writes.length),0);
      await page.getByRole("button",{name:"DM fixture",exact:true}).click();
      await poll.waitFor({state:"detached"});
      assert.equal(await copy.count(),0);
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
    } finally{await context.close();}
  }
  console.log("PASS: actual PollCard zero, leading/tied shares, keyboard native clipboard with aggregate-only snapshot, live refresh, no vote writes at 390/1280.");
}finally{await browser.close();}
