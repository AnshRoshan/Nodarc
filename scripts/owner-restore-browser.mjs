// Mounted owner restore UX using actual OwnerApp, actual API classification
// and synthetic file-choice bytes and responses. The unrelated workspace
// editor is never mounted. No archive is read, restored or sent to a server.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFile} from "node:fs/promises";
import {dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
const require=createRequire(import.meta.url),root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const {build}=require("esbuild");
const bundle=await build({absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],define:{"process.env.NODE_ENV":'"production"',"import.meta.env.BASE_URL":'"/"'},
  stdin:{resolveDir:root,loader:"jsx",contents:`
    import React,{StrictMode,useLayoutEffect,useState} from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import OwnerApp from "./src/OwnerApp";import theme from "./src/theme";
    const fixture=globalThis.fixture={requests:[],unexpected:[],logout:0,next:"refused"};
    const json=(body,status=200)=>Response.json(body,{status});
    window.fetch=async(input,init={})=>{
      const path=new URL(typeof input==="string"?input:input.url,location.href).pathname, method=init.method||"GET";
      if(method==="GET"){
        if(path==="/api/admin/orgs")return json({orgs:[]});
        if(path==="/api/admin/users")return json({users:[]});
        if(path==="/api/admin/storage")return json(null);
        if(path==="/api/audit")return json({entries:[]});
        if(path==="/api/admin/audit")return json({enabled:false,rows:0});
      }
      if(path==="/api/admin/import-all"&&method==="POST"){
        if(!(init.body instanceof File)||init.credentials!=="include"||init.redirect!=="error"||init.headers["Content-Type"]!=="application/zip"){
          fixture.unexpected.push("unexpected restore envelope");throw Error("invalid synthetic restore envelope");
        }
        fixture.requests.push({name:init.body.name,size:init.body.size}); // never inspect bytes
        if(fixture.next==="refused")return json({error:"not a valid export archive"},400);
        if(fixture.next==="unknown400")return json({error:"import failed; nothing changed"},400);
        if(fixture.next==="lost")throw Error("synthetic lost response");
        if(fixture.next==="malformed")return json({ok:true,extra:"not the exact ACK"});
        if(fixture.next==="held")return new Promise(resolve=>{fixture.ack=()=>resolve(json({ok:true}))});
      }
      fixture.unexpected.push(method+" "+path);throw Error("Unexpected synthetic request");
    };
    function App(){
      const [owner,setOwner]=useState("fictional-owner-a");
      useLayoutEffect(()=>{fixture.committedOwner=owner},[owner]);
      fixture.switchOwner=()=>setOwner(value=>value==="fictional-owner-a"?"fictional-owner-b":"fictional-owner-a");
      return <OwnerApp me={{email:owner,name:"Fictional owner",role:"root",mfa:true}}
        onLogout={()=>{fixture.logout++}} onUpdated={()=>{}}/>;
    }
    createRoot(document.getElementById("root")).render(<StrictMode><ChakraProvider theme={theme}><App/></ChakraProvider></StrictMode>);
  `},plugins:[{name:"unused-owner-workspace",setup(b){
    b.onResolve({filter:/^\.\/WorkspaceApp$/},()=>({path:"stub",namespace:"owner-restore-fixture"}));
    b.onLoad({filter:/.*/,namespace:"owner-restore-fixture"},()=>({contents:"export default function WorkspaceApp(){throw Error('Workspace must not open in this fixture')}"}));
  }}],
});
if(process.argv.includes("--bundle-only")){console.log("PASS: bundled actual OwnerApp restore confirmation with synthetic transport");process.exit(0)}
const {chromium}=(()=>{try{return require("playwright")}catch{return require("playwright-core")}})();
const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM?{executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
const favicon=await readFile(resolve(root,"public/favicon.svg"));
const fictional=name=>({name,mimeType:"application/zip",buffer:Buffer.from("synthetic non-archive")});
const longName="fictional-"+"A".repeat(170)+".zip";
async function mount(width){
  const context=await browser.newContext({viewport:{width,height:740},isMobile:width<500,hasTouch:width<500,serviceWorkers:"block"});
  const page=await context.newPage(),url="https://owner-restore.example.invalid/",unexpected=[],errors=[];
  page.on("pageerror",e=>errors.push(e.message));await page.routeWebSocket("**/*",s=>{unexpected.push("socket");s.close()});
  await page.route("**/*",r=>{
    const address=r.request().url();
    if(r.request().isNavigationRequest()&&address===url)return r.fulfill({contentType:"text/html",body:'<!doctype html><meta name="viewport" content="width=device-width"><style>html,body,#root{height:100%;margin:0}body{overflow:hidden}</style><div id="root"></div>'});
    if(address===url+"favicon.svg"&&r.request().method()==="GET")return r.fulfill({contentType:"image/svg+xml",body:favicon});
    unexpected.push(address);return r.abort();
  });
  await page.goto(url);await page.addScriptTag({content:bundle.outputFiles[0].text});
  const storage=page.getByRole("tab",{name:/^Storage/}),orgs=page.getByRole("tab",{name:/^Orgs/}),chooser=page.getByRole("button",{name:"Choose archive",exact:true}),
    input=page.locator('input[type="file"][accept=".zip"]'),dialog=page.getByRole("alertdialog",{name:"Replace this entire instance?"}),
    cancel=dialog.getByRole("button",{name:"Cancel",exact:true}),replace=dialog.getByRole("button",{name:"Replace everything",exact:true}),
    requests=()=>page.evaluate(()=>fixture.requests),logout=()=>page.evaluate(()=>fixture.logout);
  const select=async name=>{
    await chooser.scrollIntoViewIfNeeded();
    const bounds=await chooser.boundingBox();assert.ok(bounds&&bounds.height>=44&&bounds.x>=0&&bounds.x+bounds.width<=width+1&&bounds.y>=-1&&bounds.y+bounds.height<=741);
    assert.equal(await chooser.evaluate(node=>{const r=node.getBoundingClientRect();return node.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));}),true);
    const selected=page.waitForEvent("filechooser");
    if(width===320)await chooser.tap();else {await chooser.focus();await page.keyboard.press("Enter");}
    const picker=await selected;await picker.setFiles(fictional(name));await dialog.waitFor();
    assert.equal(await dialog.locator("[data-owner-restore-filename]").textContent(),name);
    await page.waitForFunction(()=>document.activeElement?.textContent?.trim()==="Cancel");
  };
  await storage.scrollIntoViewIfNeeded();await storage.click();await chooser.waitFor();
  return {context,page,storage,orgs,chooser,input,dialog,cancel,replace,select,requests,logout,async verify(){
    assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);assert.deepEqual(await page.evaluate(()=>fixture.unexpected),[]);
  }};
}
try{
  for(const width of [320,390,1280]){
    const q=await mount(width),{page,dialog,cancel,replace,chooser,input,select,requests,logout,storage,orgs}=q;
    try{
      // Bare programmatic file-input change has no picker visit, review or submit.
      await input.setInputFiles(fictional("unclaimed.zip"));assert.equal(await dialog.count(),0);assert.deepEqual(await requests(),[]);
      await select(longName);
      const modal=await dialog.boundingBox();assert.ok(modal&&modal.x>=-1&&modal.x+modal.width<=width+1);
      for(const control of [cancel,replace]){const b=await control.boundingBox();assert.ok(b&&b.height>=44&&b.x>=0&&b.x+b.width<=width+1);}
      const fileGeometry=await dialog.locator("[data-owner-restore-filename]").evaluate(n=>[n.scrollWidth,n.clientWidth]);
      assert.ok(fileGeometry[0]<=fileGeometry[1]+1,"long selected filename wraps in actual dialog");
      assert.deepEqual(await requests(),[],"selecting a file is not dispatch");
      // The default keyboard action is Cancel, never destructive replacement.
      await page.keyboard.press("Enter");await dialog.waitFor({state:"hidden"});
      await page.waitForFunction(()=>{const active=document.activeElement;if(active?.getAttribute("aria-label")!=="Choose archive")return false;const r=active.getBoundingClientRect();return r.top>=-1&&r.bottom<=innerHeight+1;});assert.deepEqual(await requests(),[]);
      await select("escape-cancel.zip");await page.keyboard.press("Escape");await dialog.waitFor({state:"hidden"});
      await page.waitForFunction(()=>{const active=document.activeElement;if(active?.getAttribute("aria-label")!=="Choose archive")return false;const r=active.getBoundingClientRect();return r.top>=-1&&r.bottom<=innerHeight+1;});assert.deepEqual(await requests(),[]);
      await select("stale-account.zip");await page.evaluate(()=>fixture.switchOwner());await page.waitForFunction(()=>fixture.committedOwner==="fictional-owner-b");await dialog.waitFor({state:"hidden"});
      await page.evaluate(()=>fixture.switchOwner());await page.waitForFunction(()=>fixture.committedOwner==="fictional-owner-a");assert.equal(await dialog.count(),0);
      await input.setInputFiles(fictional("unclaimed-again.zip"));assert.equal(await dialog.count(),0);assert.deepEqual(await requests(),[]);
      await select("deliberate-refusal.zip");await replace.click();await dialog.waitFor({state:"hidden"});
      await page.getByText(/The file is not a recognized export ZIP/).waitFor();assert.equal(await chooser.isEnabled(),true);
      assert.equal((await requests()).length,1);assert.equal(await logout(),0);
      const mode=width===320?"unknown400":width===390?"lost":"malformed";
      await page.evaluate(value=>fixture.next=value,mode);
      await select("ambiguous-restore.zip");await replace.click();await dialog.waitFor({state:"hidden"});
      await page.getByText(/Restore outcome not confirmed. Do not retry/).waitFor();assert.equal(await chooser.isDisabled(),true);
      assert.equal(await page.getByText(/nothing changed/).count(),0);assert.equal(await logout(),0);
      assert.deepEqual((await requests()).map(r=>r.name),["deliberate-refusal.zip","ambiguous-restore.zip"]);
      await orgs.click();await storage.click();await page.getByText(/Restore outcome not confirmed/).waitFor();assert.equal(await chooser.isDisabled(),true);
      assert.equal((await requests()).length,2);await q.verify();
      console.log("PASS: actual owner selection/review/cancel/scope and refused vs uncertain restore",width);
    }finally{await q.context.close();}
    const p=await mount(width);
    try{
      await p.page.evaluate(()=>fixture.next="held");await p.select("confirmed-fictional.zip");
      await p.replace.click();await p.dialog.waitFor({state:"hidden"});
      await p.page.getByText(/Restore request in progress/).waitFor();
      await p.page.waitForFunction(()=>{const active=document.activeElement;if(active?.getAttribute("role")!=="status"||!active.textContent.includes("Restore request in progress"))return false;const r=active.getBoundingClientRect();return r.top>=-1&&r.bottom<=innerHeight+1;});
      assert.equal(await p.chooser.isDisabled(),true);assert.equal(await p.chooser.getAttribute("aria-busy"),"true");
      assert.deepEqual(await p.requests(),[{name:"confirmed-fictional.zip",size:fictional("x").buffer.length}]);assert.equal(await p.logout(),0);
      await p.page.evaluate(()=>fixture.ack());await p.page.getByText(/Restore confirmed. Sign in again/).waitFor();
      assert.equal(await p.logout(),1);assert.equal(await p.chooser.isDisabled(),true);assert.equal((await p.requests()).length,1);
      await p.verify();console.log("PASS: only exact positive acknowledgement confirms and requests sign-in",width);
    }finally{await p.context.close();}
  }
  // A confirmed old request must not invoke the logout callback for a new
  // local owner visit; the completed destructive operation is still locked.
  const stale=await mount(390);
  try{
    await stale.page.evaluate(()=>fixture.next="held");await stale.select("old-owner-confirmed.zip");
    await stale.replace.click();await stale.page.getByText(/Restore request in progress/).waitFor();
    await stale.page.evaluate(()=>fixture.switchOwner());await stale.page.waitForFunction(()=>fixture.committedOwner==="fictional-owner-b");
    await stale.page.evaluate(()=>fixture.switchOwner());await stale.page.waitForFunction(()=>fixture.committedOwner==="fictional-owner-a");
    await stale.page.evaluate(()=>fixture.ack());await stale.page.getByText(/Restore confirmed. Sign in again/).waitFor();
    assert.equal(await stale.logout(),0);assert.equal(await stale.chooser.isDisabled(),true);assert.equal((await stale.requests()).length,1);
    await stale.verify();console.log("PASS: stale owner completion cannot sign out the replacement local owner visit");
  }finally{await stale.context.close();}
}finally{await browser.close()}
