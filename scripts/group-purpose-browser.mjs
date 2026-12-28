// Opt-in mounted membership dialog checks: only fake people, fake purposes and
// same-origin intercepted requests. NODE_PATH: app deps, esbuild, Playwright
// Core; NODARC_TEST_CHROMIUM: local Chromium binary.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url),root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const {build}=require("esbuild"),{chromium}=require("playwright-core");
const {outputFiles}=await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"'},
  stdin:{loader:"jsx",resolveDir:root,contents:`
    import {createRoot} from "react-dom/client";import {ChakraProvider} from "@chakra-ui/react";
    import Dialog from "./src/GroupMembershipDialog";
    const email=new URL(location.href).searchParams.get("member")==="1"?"member@example.invalid":"owner@example.invalid";
    createRoot(document.getElementById("root")).render(
      <ChakraProvider><Dialog groupName="Team" groupScope="group"
        scope={{groupId:7,orgId:5,actorEmail:email,actorRole:"user"}}
        onChanged={()=>{}} onClose={()=>{}} onLeft={()=>{}} /></ChakraProvider>);
  `},
});
const browser=await chromium.launch({headless:true,executablePath:process.env.NODARC_TEST_CHROMIUM});
const origin="https://purpose.example.invalid";
const group={id:7,org_id:5,scope:"group",name:"Team",created_by:1};
const people=[
  {id:1,name:"Owner",email:"owner@example.invalid",role:"user"},
  {id:2,name:"Member",email:"member@example.invalid",role:"user"},
];
async function mount(member,viewport){
  const page=await browser.newPage({viewport,serviceWorkers:"block"});
  const state={purpose:"<b>Plan together</b>",failRead:false,failNext:false,conflictNext:false,hide:false,holdNext:null};
  const writes=[],errors=[];
  page.setDefaultTimeout(12000);page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",async route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.origin!==origin)throw Error("Unexpected external request");
    if(url.pathname==="/")return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
    const data=()=>({group_id:7,org_id:5,scope:"group",purpose:state.purpose,can_manage:!member});
    if(req.method()==="GET"){
      if(url.pathname==="/api/me")return route.fulfill({json:people[member?1:0]});
      if(url.pathname==="/api/org")return route.fulfill({json:{org:{id:5},groups:[group],members:people,workspaces:[],isOwner:false}});
      if(url.pathname==="/api/groups/7")return route.fulfill({json:{group,member_ids:[1,2],workspaces:[]}});
      if(url.pathname==="/api/groups/7/audience")return route.fulfill({status:503});
      if(url.pathname==="/api/groups/7/purpose"){
        if(state.hide)return route.fulfill({status:403});
        if(state.failRead)return route.fulfill({status:503});
        return route.fulfill({json:data()});
      }
    }
    if(url.pathname==="/api/groups/7/purpose"&&req.method()==="PUT"){
      assert.equal(member,false);
      assert.equal(req.headers()["x-cortex-purpose-action"],"1");
      const body=req.postDataJSON();writes.push(body);
      assert.equal(body.expected,state.purpose);
      if(state.conflictNext){state.conflictNext=false;state.purpose="Changed by teammate";return route.fulfill({status:409});}
      state.purpose=body.purpose;
      if(state.holdNext){await state.holdNext;state.holdNext=null;}
      if(state.failNext){state.failNext=false;state.failRead=true;return route.abort("failed");}
      return route.fulfill({json:data()});
    }
    throw Error("Unexpected fixture request: "+req.method()+" "+url.pathname);
  });
  await page.goto(origin+(member?"?member=1":""));await page.addScriptTag({content:outputFiles[0].text});
  await page.getByText("<b>Plan together</b>",{exact:true}).waitFor();
  return {page,state,writes,errors};
}
try{
  const m=await mount(true,{width:1280,height:900});
  assert.equal(await m.page.getByRole("button",{name:"Edit purpose",exact:true}).count(),0);
  assert.equal(await m.page.getByText("<b>Plan together</b>",{exact:true}).locator("b").count(),0);
  m.state.hide=true;await m.page.getByRole("button",{name:"Refresh purpose",exact:true}).click();
  await m.page.getByText("Group purpose is unavailable. Refresh to check again.",{exact:true}).waitFor();
  assert.equal(await m.page.getByText("<b>Plan together</b>",{exact:true}).count(),0);assert.deepEqual(m.writes,[]);
  assert.deepEqual(m.errors,[]);await m.page.close();

  const {page,state,writes,errors}=await mount(false,{width:390,height:844});
  const edit=page.getByRole("button",{name:"Edit purpose",exact:true});
  const input=page.getByRole("textbox",{name:"Purpose shared with people who can access this group"});
  const save=page.getByRole("button",{name:"Save purpose",exact:true});
  const clear=page.getByRole("button",{name:"Clear purpose",exact:true});
  const refresh=page.getByRole("button",{name:"Refresh purpose",exact:true});
  await edit.press("Enter");await input.waitFor();assert.equal(await input.evaluate(e=>document.activeElement===e),true);
  await input.fill("Unsaved");await page.getByRole("button",{name:"Cancel purpose edit",exact:true}).press("Enter");
  await edit.waitFor();assert.deepEqual(writes,[]);
  await edit.click();await input.fill("é".repeat(141));assert.equal(await save.isDisabled(),true);
  let release;state.holdNext=new Promise(resolve=>{release=resolve});
  await input.fill("Coordinate this sprint");await save.click();
  await page.getByRole("button",{name:"Done",exact:true}).waitFor();
  assert.equal(await page.getByRole("button",{name:"Done",exact:true}).isDisabled(),true);
  assert.equal(await page.getByRole("button",{name:"Remove Member (member@example.invalid)",exact:true}).isDisabled(),true);
  release();await page.getByText("Purpose saved.",{exact:true}).waitFor();
  assert.deepEqual(writes,[{expected:"<b>Plan together</b>",purpose:"Coordinate this sprint"}]);
  await edit.click();await input.fill("Lost race");state.conflictNext=true;await save.click();
  await page.getByText("Purpose changed. Review the current value before saving.",{exact:true}).waitFor();
  await page.getByText("Changed by teammate",{exact:true}).waitFor();assert.equal(writes.length,2);
  await edit.click();await input.fill("");await clear.click();await page.getByText("Purpose cleared.",{exact:true}).waitFor();
  await page.getByText("No purpose set.",{exact:true}).waitFor();
  assert.deepEqual(writes[2],{expected:"Changed by teammate",purpose:""});
  await edit.click();await input.fill("New purpose");state.failNext=true;await save.click();
  await page.getByText("Purpose change not confirmed. Refresh to review the current value; nothing was retried.",{exact:true}).waitFor();
  await page.getByText("Group purpose is unavailable. Refresh to check again.",{exact:true}).waitFor();
  assert.equal(writes.length,4);assert.equal(await edit.count(),0);
  await refresh.click();await page.getByText("Group purpose is unavailable. Refresh to check again.",{exact:true}).waitFor();
  assert.equal(writes.length,4);
  state.failRead=false;await refresh.click();await page.getByText("New purpose",{exact:true}).waitFor();
  assert.equal(writes.length,4);assert.deepEqual(errors,[]);
  console.log("PASS: mounted desktop member read-only and access loss; mobile manager explicit save/clear, keyboard/cancel, byte bounds, conflict and lost-receipt read-only recovery.");
}finally{await browser.close()}
