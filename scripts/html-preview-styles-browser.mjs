// Mounted HTML preview acceptance with synthetic workspace/stylesheet reads.
// Requires esbuild, app dependencies, Playwright and Chromium. No backend,
// account data, or real document/network resource is used.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname,resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url);
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const {build}=require("esbuild"),{chromium}=require("playwright");
const bundle=await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"'},
  stdin:{resolveDir:root,loader:"jsx",contents:`
    import React,{useState} from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import HtmlPreview from "./src/HtmlPreview";
    import theme from "./src/theme";
    const row=(id,path,ws=5,size=20)=>({id,path,workspace_id:ws,doc_id:"fixture-"+id,size,kind:"text",mime:null});
    const a=row(1,"docs/a/page.html"),b=row(2,"docs/b/page.html"),c=row(3,"docs/a/page.html",6);
    const files=[
      a,b,row(11,"docs/a/theme.css"),row(12,"docs/b/theme.css"),row(13,"docs/a/large-response.css"),
      row(14,"docs/a/metadata-large.css",5,999999),row(15,"docs/a/extra.css"),
      row(16,"docs/a/secret.md"),row(17,"docs/a/script.js"),row(18,"docs/a/unrelated.css"),
      ...Array.from({length:10},(_,i)=>row(21+i,"docs/a/style-"+i+".css"))
    ];
    const rows6=[c,row(31,"docs/a/theme.css",6)];
    window.calls=[];window.pending=[];window.streamCancels=0;
    window.noSource=false;window.denyWorkspace=false;
    window.fetch=async(input,init={})=>{
      const path=new URL(String(input),location.href).pathname;
      window.calls.push({path,signal:init.signal,method:init.method||"GET",cache:init.cache,credentials:init.credentials,redirect:init.redirect});
      const wk=/^\\/api\\/workspaces\\/(\\d+)$/.exec(path);
      if(wk){
        if(window.denyWorkspace)return new Response("",{status:403});
        const id=+wk[1];const roster=id===5?files:rows6;
        return new Response(JSON.stringify({workspace:{id,group_id:1,created_by:1,name:"Fixture",slug:"fixture"},
          files:window.noSource?roster.filter(f=>f.id!==1):roster}),{headers:{"content-type":"application/json"}});
      }
      if(!/^\\/api\\/files\\/\\d+\\/raw$/.test(path))throw Error("Unexpected "+path);
      // Intentionally ignore abort in the fixture to prove late-result fencing.
      return new Promise(resolve=>window.pending.push({path,signal:init.signal,resolve}));
    };
    window.answer=(i,text,status=200,mime="text/plain")=>window.pending[i].resolve(
      new Response(text,{status,headers:{"content-type":mime}}));
    window.oversize=i=>window.pending[i].resolve(new Response(new ReadableStream({
      start(controller){controller.enqueue(new TextEncoder().encode("/* OVERSIZE_PREFIX */"+"x".repeat(262144)));},
      cancel(){window.streamCancels++}
    }),{headers:{"content-type":"text/plain"}}));
    const html=(label,hrefs)=>"<html><head>"+hrefs.map(h=>'<link rel="stylesheet" href="'+h+'">').join("")+
      '</head><body><p>'+label+'</p><a href="https://external.example.invalid/">External</a><script>window.unexpected=true</script></body></html>';
    function App(){
      const [view,setView]=useState({file:a,text:html("No styles",[])});
      window.show=(which,label,hrefs)=>setView({file:which==="a"?a:which==="b"?b:c,text:html(label,hrefs)});
      return <ChakraProvider theme={theme}><div style={{display:"flex",height:"500px"}}><HtmlPreview {...view}/></div></ChakraProvider>;
    }
    createRoot(document.getElementById("root")).render(<App/>);`}
});
const browser=await chromium.launch({headless:true,
  ...(process.env.NODARC_TEST_CHROMIUM?{executablePath:process.env.NODARC_TEST_CHROMIUM}:{})});
try {
  // A fresh context has no worker; Playwright's serviceWorkers:block
  // instrumentation touches navigator.serviceWorker inside opaque sandbox
  // frames, where that property intentionally throws.
  const page=await browser.newPage({viewport:{width:390,height:600}});
  const errors=[],network=[];page.on("pageerror",e=>errors.push(e.message));page.setDefaultTimeout(8000);
  await page.route("**/*",route=>{
    if(route.request().isNavigationRequest()&&route.request().url()==="https://html-preview.example.invalid/")
      return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
    network.push(route.request().url());return route.abort();
  });
  await page.routeWebSocket("**/*",ws=>ws.close());
  await page.goto("https://html-preview.example.invalid/");
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  const iframe=page.getByTitle("HTML preview"),frame=page.frameLocator('iframe[title="HTML preview"]');
  const src=()=>iframe.getAttribute("srcdoc");
  const show=(which,label,hrefs)=>page.evaluate(([which,label,hrefs])=>window.show(which,label,hrefs),[which,label,hrefs]);
  const waitPending=n=>page.waitForFunction(n=>window.pending.length>=n,n);
  const calls=()=>page.evaluate(()=>window.calls.map(({path,method})=>[path,method]));
  const answer=(i,text,status=200,mime="text/plain")=>page.evaluate(([i,text,status,mime])=>window.answer(i,text,status,mime),[i,text,status,mime]);
  const missing=()=>page.getByRole("status").getByText("Some local styles are unavailable.",{exact:true}).waitFor();
  const cssVisible=marker=>page.waitForFunction(marker=>document.querySelector("iframe")?.getAttribute("srcdoc")?.includes(marker),marker);
  await frame.getByText("No styles",{exact:true}).waitFor();
  assert.deepEqual(await calls(),[]);assert.equal(await iframe.getAttribute("sandbox"),"");
  assert.ok(!(await src()).includes("<script"));assert.match(await src(),/https:\/\/external\.example\.invalid/);
  // A -> B -> A, with old promises deliberately responding later. Duplicate
  // aliases to the same stylesheet still issue just one raw read.
  await show("a","Old A",["theme.css","./theme.css?v=1","secret.md","?query",""]);
  await waitPending(1);assert.deepEqual(await calls(),[["/api/workspaces/5","GET"],["/api/files/11/raw","GET"]]);
  assert.ok(!(await src()).includes('<link rel="stylesheet"'));
  await show("b","B",["theme.css"]);await waitPending(2);
  assert.ok(await page.evaluate(()=>window.pending[0].signal.aborted));
  await show("a","New A",["theme.css"]);await waitPending(3);
  assert.ok(await page.evaluate(()=>window.pending[1].signal.aborted));
  await answer(2,"/* NEW_A */ p{color:rgb(7,8,9)}");await cssVisible("NEW_A");
  await answer(0,"/* STALE_A */");await answer(1,"/* STALE_B */");
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  assert.ok(!(await src()).includes("STALE_A")&&!(await src()).includes("STALE_B"));
  // Body-only edits with the same CSS references do not refetch.
  const beforeEdit=await calls();
  await show("a","Edited A",["theme.css"]);
  await frame.getByText("Edited A",{exact:true}).waitFor();assert.match(await src(),/NEW_A/);
  assert.deepEqual(await calls(),beforeEdit);
  // New workspace, same path: no prior CSS ever renders, and the raw-text
  // escape prevents a malicious-looking CSS string becoming iframe markup.
  await show("c","Other workspace",["theme.css"]);await waitPending(4);
  assert.ok(!(await src()).includes("NEW_A"));assert.equal(await page.evaluate(()=>window.pending[3].path),"/api/files/31/raw");
  await answer(3,'/* OTHER */ p{color:rgb(1,2,3)} p::before{content:"</STYLE><img src=intrusion>"}');
  await cssVisible("OTHER");await frame.locator("style").waitFor({state:"attached"});
  assert.equal(await frame.locator("p").evaluate(el=>getComputedStyle(el).color),"rgb(1, 2, 3)");
  assert.equal(await frame.locator("img").count(),0);
  // One access-denied response discards even the other style admitted in the
  // same batch, with no arbitrary local URL fallback in the iframe.
  await show("a","Denied",["theme.css","extra.css"]);await waitPending(6);
  const ids=await page.evaluate(()=>window.pending.slice(4,6).map(p=>p.path));
  await answer(4+ids.indexOf("/api/files/11/raw"),"/* PARTIAL */");
  await answer(4+ids.indexOf("/api/files/15/raw"),"DENIAL_BODY",403);
  await missing();assert.ok(!/PARTIAL|DENIAL_BODY|rel="stylesheet"/.test(await src()));
  // The server may exceed a misleading small roster size; the stream reader
  // cancels beyond the limit and refuses the partial stylesheet entirely.
  await show("a","Oversize response",["large-response.css"]);await waitPending(7);
  await page.evaluate(()=>window.oversize(6));await missing();
  assert.equal(await page.evaluate(()=>window.streamCancels),1);assert.ok(!(await src()).includes("OVERSIZE_PREFIX"));
  await show("a","Oversize metadata",["metadata-large.css"]);await missing();
  assert.equal(await page.evaluate(()=>window.pending.length),7);
  // At most eight distinct reference requests are issued.
  await show("a","Many styles",Array.from({length:10},(_,i)=>"style-"+i+".css"));
  await waitPending(15);
  assert.equal(await page.evaluate(()=>window.pending.length),15);
  assert.deepEqual(await page.evaluate(()=>window.pending.slice(7).map(x=>x.path)),
    Array.from({length:8},(_,i)=>"/api/files/"+(21+i)+"/raw"));
  for(let i=7;i<15;i++)await answer(i,"/* bounded "+i+" */");
  await missing();assert.equal((await src()).match(/<style>/g)?.length,8);
  // A removed source is not authorization to request any sibling asset.
  await page.evaluate(()=>window.noSource=true);
  await show("a","Removed source",["theme.css"]);await missing();
  assert.equal(await page.evaluate(()=>window.pending.length),15);
  await page.evaluate(()=>{window.noSource=false;window.denyWorkspace=true;});
  await show("b","Denied workspace",["theme.css"]);await missing();
  assert.equal(await page.evaluate(()=>window.pending.length),15);
  // No unrelated file reads or writes, no direct iframe CSS fallback, and no
  // external requests. Every raw read uses an abort signal and no-store.
  const readPaths=(await calls()).filter(([path])=>path.includes("/files/")).map(([path])=>path);
  for(const id of [14,16,17,18,29,30])assert.ok(!readPaths.includes("/api/files/"+id+"/raw"));
  assert.ok(await page.evaluate(()=>window.calls.filter(x=>x.path.includes("/files/")).every(
    x=>x.signal&&x.cache==="no-store"&&x.credentials==="same-origin"&&x.redirect==="error")));
  assert.ok((await calls()).every(([,method])=>method==="GET"));
  assert.deepEqual(network,[]);assert.deepEqual(errors,[]);
  console.log("Passed: actual HTML preview reference-only CSS, stale/aborted visits, bounded streaming/count, denied/removed sources and no unrelated requests.");
} finally {await browser.close()}
