// Optional mounted QA. No real server or accounts; every browser request is intercepted.
// NODE_PATH=<shared test deps> node scripts/chat-viewed-receipts-browser.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url);
const { build }=require("esbuild");
const { chromium }=require("playwright");
const root=process.argv[2] ? resolve(process.argv[2]) : resolve(dirname(fileURLToPath(import.meta.url)),"..");

const bundle=await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"'},
  stdin:{resolveDir:root,loader:"jsx",contents:
    'import React,{useRef,useState} from "react"; import {createRoot} from "react-dom/client";'+
    'import {ChakraProvider} from "@chakra-ui/react";'+
    'import ViewedReceiptPreference from "./src/ViewedReceiptPreference"; import {useViewedReceipts} from "./src/useViewedReceipts";'+
    'const rows=[{id:1,email:"self@example.invalid"},{id:2,email:"peer@example.invalid"},{id:3,email:"peer@example.invalid"},{id:4,email:"peer@example.invalid"},{id:5,email:"peer@example.invalid"},{id:6,email:"peer@example.invalid"},{id:7,email:"peer@example.invalid"},{id:8,email:"peer@example.invalid"}];'+
    'function Chat({kind}){const scrollRef=useRef(null), active=useRef(true);const [covered,setCovered]=useState(false),[prefs,setPrefs]=useState(false);'+
    'const groupId=kind==="group"?7:null; const receipts=useViewedReceipts({scopeKey:groupId===null?null:"fixture-group",groupId,authorized:true,reportingSurface:true,viewerEmail:rows[0].email,liveIncoming:rows,timeline:rows,scrollRef,active});'+
    'return <div><button onClick={()=>setCovered(!covered)}>Toggle cover</button><button onClick={()=>setPrefs(!prefs)}>Same-window preference</button><button onClick={()=>receipts.requestCount(1)} disabled={!receipts.canQuery}>Check own count</button><button onClick={()=>receipts.requestCount(2)}>Check incoming count fixture</button>'+
    '<output>{receipts.countFor(1)?.label}</output><div style={{position:"relative",width:300}}><div id="pane" ref={scrollRef} style={{height:140,overflow:"auto"}}>'+
    '{rows.map(r=><div data-chat-row={r.id} key={r.id} style={{height:100,border:"1px solid #888"}}>Fictional message {r.id}</div>)}</div>'+
    '{covered&&<div id="cover" style={{position:"absolute",inset:0,zIndex:10,background:"#444"}}/>}</div>{prefs&&<ViewedReceiptPreference/>}</div>}'+
    'function App(){const [view,setView]=useState("settings");return <ChakraProvider><nav>'+
    '<button onClick={()=>setView("settings")}>Settings fixture</button><button onClick={()=>setView("group")}>Group fixture</button>'+
    '<button onClick={()=>setView("dm")}>DM fixture</button><button onClick={()=>setView("personal")}>Personal fixture</button></nav>'+
    '{view==="settings"?<ViewedReceiptPreference/>:<Chat key={view} kind={view}/>}</ChakraProvider>}'+
    'createRoot(document.getElementById("root")).render(<App/>);'
  },
  plugins:[{name:"synthetic-viewed-api",setup(b){
    b.onResolve({filter:/^\.\/crypto$/},args=>{
      if(!args.importer.endsWith("/chatViewedClient.ts"))return;
      return {path:"crypto",namespace:"viewed-fixture"};
    });
    b.onLoad({filter:/.*/,namespace:"viewed-fixture"},()=>({loader:"js",resolveDir:resolve(root,"src"),contents:
      'import {FetchError} from "./crypto.ts"; let enabled=false; window.__calls=[]; window.__abortedReports=0;'+
      'export async function encFetch(path,opts){'+
      'if(opts.signal?.aborted)throw new DOMException("aborted","AbortError");'+
      'window.__calls.push({path,method:opts.method,body:opts.body,headers:opts.headers});'+
      'if(path==="/api/chat/viewed-preference"&&opts.method==="GET")return {enabled,available:true};'+
      'if(path==="/api/chat/viewed-preference"&&opts.method==="PUT"){if(opts.headers["X-Cortex-Viewed-Action"]!=="1")throw Error("missing marker");if(window.__holdPreference){window.__holdPreference=false;return new Promise((resolve,reject)=>{window.__settlePreference=known=>{if(known){enabled=opts.body.enabled;resolve({enabled,available:true})}else reject(Error("unconfirmed fixture response"))}})}enabled=opts.body.enabled;return {enabled,available:true}}'+
      'if(path==="/api/chat/viewed"&&opts.method==="POST"){if(!enabled||opts.headers["X-Cortex-Viewed-Action"]!=="1")throw Error("not admitted");if(window.__holdNextReport){window.__holdNextReport=false;return new Promise((resolve,reject)=>{window.__ackReport=()=>resolve({ok:true});opts.signal.addEventListener("abort",()=>{window.__abortedReports++;reject(new DOMException("aborted","AbortError"))},{once:true})})}return {ok:true}}'+
      'if(path==="/api/chat/viewed?group_id=7&message_id=1"&&opts.method==="GET"){if(window.__denyCount)throw new FetchError(403,"not admitted");return {message_id:1,reported_viewers:3}}throw Error("unexpected endpoint");}'
    }));
  }}],
});
if(process.env.NODARC_VIEWED_BUNDLE_ONLY==="1"){console.log("PASS synthetic viewed fixture bundle");process.exit(0)}
const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM?{executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
try {
  const context=await browser.newContext({viewport:{width:390,height:844},serviceWorkers:"block"});
  try {
    const page=await context.newPage(), unexpected=[],errors=[];
    page.on("pageerror",error=>errors.push(error.message));
    await context.routeWebSocket("**/*",socket=>{unexpected.push("websocket");socket.close()});
    const origin="https://viewed-fixture.example.invalid/";
    await context.route("**/*",route=>{
      const req=route.request();
      if(req.url()===origin&&req.isNavigationRequest()&&req.method()==="GET")
        return route.fulfill({contentType:"text/html",body:'<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>'});
      unexpected.push(req.method()+" "+req.url());return route.abort();
    });
    await page.goto(origin);
    await page.addScriptTag({content:bundle.outputFiles[0].text});
    const click=async name=>page.getByRole("button",{name,exact:true}).click();
    const calls=()=>page.evaluate(()=>window.__calls);
    const reports=()=>page.evaluate(()=>window.__calls.filter(call=>call.method==="POST").map(call=>call.body));
    const wait=()=>page.waitForTimeout(850); // observed dwell is shorter; no report must survive this interval
    const scroll=top=>page.locator("#pane").evaluate((el,value)=>{el.scrollTop=value},top);
    await page.getByText("Not sharing reports",{exact:true}).waitFor();
    assert.equal((await calls()).filter(c=>c.method==="PUT").length,0);
    await click("Group fixture"); await page.locator("#pane").waitFor(); await scroll(100); await wait();
    assert.deepEqual(await reports(),[],"Off-by-default never reports even when a row is visible");
    await click("Settings fixture");await page.getByText("Not sharing reports",{exact:true}).waitFor();
    await page.getByLabel("Share message view receipts").press("Space");
    await page.getByText("Sharing reports",{exact:true}).waitFor();
    const change=(await calls()).filter(c=>c.method==="PUT");
    assert.deepEqual(change.map(c=>[c.body,c.headers]),[[{enabled:true},{"X-Cortex-Viewed-Action":"1"}]]);
    await click("Group fixture");await page.locator("#pane").waitFor();await wait();
    assert.deepEqual(await reports(),[],"Own row and mostly clipped incoming row are not reported");
    await scroll(100);
    await page.waitForFunction(()=>window.__calls.filter(call=>call.method==="POST").length===1);
    assert.deepEqual(await reports(),[{group_id:7,message_ids:[2]}]);
    await scroll(0);await wait();await scroll(100);await wait();
    assert.deepEqual(await reports(),[{group_id:7,message_ids:[2]}],"No replay of already attempted receipt");
    await click("Toggle cover");await scroll(200);await wait();
    assert.equal((await reports()).length,1,"An overlay-obscured row is not viewed");
    await click("Toggle cover");await scroll(201);
    await page.waitForFunction(()=>window.__calls.filter(call=>call.method==="POST").length===2);
    assert.deepEqual(await reports(),[{group_id:7,message_ids:[2]},{group_id:7,message_ids:[3]}]);
    await click("Check incoming count fixture");
    assert.equal((await calls()).filter(c=>c.path.includes("message_id=2")).length,0,"Incoming count is never queried");
    await click("Check own count");
    await page.getByText("Viewed by 3 (among people who share receipts) · snapshot",{exact:true}).waitFor();
    await click("Check own count");
    assert.equal((await calls()).filter(c=>c.path.includes("message_id=1")).length,1,"Duplicate explicit checks while fresh are coalesced");
    // A scroll during an acknowledged write must get an independent fresh dwell
    // even without a later resize, snapshot or scroll event.
    await page.evaluate(()=>{window.__holdNextReport=true});
    await scroll(300);
    await page.waitForFunction(()=>window.__calls.filter(call=>call.method==="POST").length===3);
    await scroll(400);await wait();
    assert.equal((await reports()).length,3,"Only one report is in flight; next visible row has not been queued");
    await page.evaluate(()=>window.__ackReport());
    await page.waitForFunction(()=>window.__calls.filter(call=>call.method==="POST").length===4);
    await wait();
    assert.deepEqual(await reports(),[
      {group_id:7,message_ids:[2]}, {group_id:7,message_ids:[3]},
      {group_id:7,message_ids:[4]}, {group_id:7,message_ids:[5]},
    ],"Successful ACK triggers a fresh visible dwell without re-sending prior rows");
    // Keep the same chat mounted under a sibling preference component.
    await click("Same-window preference");
    await page.getByText("Sharing reports",{exact:true}).waitFor();
    await page.waitForFunction(()=>Array.from(document.querySelectorAll("button")).some(b=>b.textContent==="Check own count"&&!b.disabled));
    await page.evaluate(()=>{window.__holdNextReport=true});
    await scroll(500);
    await page.waitForFunction(()=>window.__calls.filter(call=>call.method==="POST").length===5);
    await page.evaluate(()=>{window.__holdPreference=true});
    await page.getByLabel("Share message view receipts").press("Space");
    await page.getByText("Confirming preference…",{exact:true}).waitFor();
    await page.waitForFunction(()=>window.__abortedReports===1);
    await scroll(600);await wait();
    assert.equal((await reports()).length,5,"Pending consent change aborts in-flight reporting and blocks new views");
    await page.evaluate(()=>window.__settlePreference(false));
    await page.getByText("Preference unavailable or change not confirmed. Check again before changing.",{exact:true}).waitFor();
    await scroll(700);await wait();
    assert.equal((await reports()).length,5,"Uncertain consent result stays off while the same chat remains mounted");
    await click("Check preference again");
    await page.getByText("Sharing reports",{exact:true}).waitFor();
    await page.waitForFunction(()=>window.__calls.filter(call=>call.method==="POST").length===6);
    assert.deepEqual(await reports(),[
      {group_id:7,message_ids:[2]}, {group_id:7,message_ids:[3]},
      {group_id:7,message_ids:[4]}, {group_id:7,message_ids:[5]},
      {group_id:7,message_ids:[6]}, {group_id:7,message_ids:[8]},
    ],"Confirmed explicit reread admits only the freshly visible row, no replay or hidden historical row");

    await page.evaluate(()=>{window.__denyCount=true});
    await click("Check own count");
    await page.getByText("Shared view count unavailable",{exact:true}).waitFor();
    assert.ok(await page.getByRole("button",{name:"Check own count",exact:true}).isDisabled());
    await scroll(600);await wait();
    assert.equal((await reports()).length,6,"Scoped count access denial stops further reports in the mounted conversation");
    await page.getByLabel("Share message view receipts").press("Space");
    await page.getByText("Not sharing reports",{exact:true}).waitFor();
    for (const view of ["DM fixture","Personal fixture"]) {
      await click(view);await page.locator("#pane").waitFor();await scroll(400);await wait();
      assert.equal((await reports()).length,6,"No DM or personal reporting");
      assert.ok(await page.getByRole("button",{name:"Check own count",exact:true}).isDisabled());
    }
    await click("Group fixture");await page.locator("#pane").waitFor();await scroll(400);await wait();
    assert.equal((await reports()).length,6,"Confirmed opt-out stops reports even on a new mounted scope");
    assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
    console.log("PASS mounted opted-in viewed receipt preference, actual visible incoming rows, no replay, covered row, scoped explicit count, and excluded conversations");
  } finally {await context.close()}
} finally {await browser.close()}
