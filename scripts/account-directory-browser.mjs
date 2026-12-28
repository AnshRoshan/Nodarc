// Opt-in mounted account-directory regression with actual Settings/OwnerApp,
// synthetic rosters only. NODE_PATH: app deps, esbuild, Playwright Core;
// NODARC_TEST_CHROMIUM: local Chromium binary. No backend or external data.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url),root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const {build}=require("esbuild"),{chromium}=require("playwright-core");
const {outputFiles}=await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"',"import.meta.env.BASE_URL":'"/"'},
  stdin:{resolveDir:root,loader:"jsx",contents:`
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import Settings from "./src/Settings"; import OwnerApp from "./src/OwnerApp"; import theme from "./src/theme";
    const manager={id:1,email:"fixture-manager",name:"Manager",role:"admin",org_id:7,org_name:"Team",mfa:false};
    const one={id:2,email:"fixture-sam-one",name:"Sam",role:"user",org_id:7,org_name:"Team"};
    const two={id:3,email:"fixture-sam-two",name:"Sam",role:"admin",org_id:7,org_name:"Team"};
    const other={id:4,email:"fixture-sam-other",name:"Sam",role:"user",org_id:8,org_name:"Team"};
    const unassigned={id:5,email:"fixture-[unassigned]",name:"New user",role:"user",org_id:null,org_name:null};
    const root=new URLSearchParams(location.search).get("role")==="root";
    const me=root?{email:"fixture-owner",role:"root",name:"Owner",mfa:false}:manager;
    const users=root?[manager,one,two,other,unassigned]:[manager,one,two];
    const requests=window.requests=[];
    const json=body=>new Response(JSON.stringify(body));
    window.fetch=async(input,init={})=>{
      const path=new URL(typeof input==="string"?input:input.url,location.href).pathname,method=init.method||"GET";
      requests.push([method,path]);
      if(method!=="GET")throw Error("Unexpected mutation in read-only account directory fixture");
      if(path==="/api/admin/users")return json({users});
      if(path==="/api/admin/orgs")return json({orgs:[{id:7,name:"Team",slug:"first-team",members:3,workspaces:1},{id:8,name:"Team",slug:"second-team",members:1,workspaces:0}]});
      if(path==="/api/admin/storage")return json(null);
      if(path==="/api/audit")return json({entries:[]});
      if(path==="/api/admin/audit")return json({enabled:false,rows:0});
      if(path==="/api/me")return json(me);
      throw Error("Unexpected fixture request: "+path);
    };
    const App=root?OwnerApp:Settings;
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}><App me={me} onClose={()=>{}} onLogout={()=>{}} onUpdated={()=>{}}/></ChakraProvider>);
  `},
  plugins:[{name:"unused-owner-workspace",setup(b){
    b.onResolve({filter:/^\.\/WorkspaceApp$/},()=>({path:"stub",namespace:"qa"}));
    b.onLoad({filter:/.*/,namespace:"qa"},()=>({contents:"export default function WorkspaceApp(){return null}"}));
  }}],
});
const browser=await chromium.launch({headless:true,executablePath:process.env.NODARC_TEST_CHROMIUM});
try {
  async function mount(role,width) {
    const page=await browser.newPage({viewport:{width,height:830},serviceWorkers:"block"}),errors=[],external=[];
    page.setDefaultTimeout(12000);page.on("pageerror",e=>errors.push(e.message));
    const origin="https://directory.example.invalid";
    await page.route("**/*",route=>{
      const u=route.request().url();
      if(u===origin+"/?role="+role&&route.request().isNavigationRequest())
        return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root" style="display:flex;height:100vh"></div>'});
      if(u===origin+"/favicon.svg")return route.fulfill({contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg"/>'});
      external.push(u);return route.abort();
    });
    await page.goto(origin+"/?role="+role);await page.addScriptTag({content:outputFiles[0].text});
    const search=page.getByRole("textbox",{name:"Search accounts"});
    const roleFilter=page.getByRole("combobox",{name:"Filter by role"});
    const organization=page.getByRole("combobox",{name:"Filter by organization"});
    const clear=page.getByRole("button",{name:"Clear filters",exact:true});
    const show=(shown,total)=>page.getByText(`Showing ${shown} of ${total} accounts`,{exact:true}).waitFor();
    const row=login=>page.getByRole("combobox",{name:`Role for ${login}`,exact:true});
    return{page,errors,external,search,roleFilter,organization,clear,show,row,requests:()=>page.evaluate(()=>window.requests.slice())};
  }
  const a=await mount("admin",390),p=a.page;
  await p.getByRole("button",{name:"Org members",exact:true}).click();
  await a.show(3,3);assert.equal(await a.organization.count(),0);assert.equal(await a.clear.isDisabled(),true);
  const before=await a.requests();
  await a.search.fill("  SAM ");await a.show(2,3);
  assert.equal(await a.row("fixture-sam-one").count(),1);assert.equal(await a.row("fixture-sam-two").count(),1);
  await a.roleFilter.selectOption("admin");await a.show(1,3);
  assert.equal(await a.row("fixture-sam-one").count(),0);
  // The retained row still carries its real account, even with a same-name
  // neighbor; open the existing role review and cancel without any write.
  await a.row("fixture-sam-two").selectOption("user");
  const dialog=p.getByRole("alertdialog",{name:"Review account role change",exact:true});
  await dialog.getByText(/fixture-sam-two/).waitFor();
  await dialog.getByRole("button",{name:"Cancel",exact:true}).click();await dialog.waitFor({state:"hidden"});
  await a.search.fill("no matching account");await a.show(0,3);
  await p.getByText("No accounts match these filters.",{exact:true}).waitFor();
  await p.getByText("Invite someone to Team",{exact:true}).waitFor();await p.getByText("Add a member",{exact:true}).waitFor();
  await a.clear.press("Enter");await a.show(3,3);
  assert.equal(await a.search.inputValue(),"");assert.equal(await a.roleFilter.inputValue(),"all");
  assert.deepEqual(await a.requests(),before);assert.deepEqual(a.errors,[]);assert.deepEqual(a.external,[]);await p.close();

  const o=await mount("root",1280),r=o.page;
  await r.getByRole("tab",{name:/Accounts/}).click();await o.show(5,5);
  await o.organization.getByRole("option",{name:"Team (second-team)",exact:true}).waitFor({state:"attached"});
  await r.waitForFunction(()=>window.requests.length>=5);
  const ownerBefore=await o.requests();
  await o.search.fill("sam");await o.show(3,5);
  await o.organization.selectOption("8");await o.show(1,5);
  assert.equal(await o.row("fixture-sam-other").count(),1);assert.equal(await o.row("fixture-sam-one").count(),0);
  await o.roleFilter.selectOption("admin");await o.show(0,5);
  await r.getByText("No accounts match these filters.",{exact:true}).waitFor();
  await o.clear.press("Enter");await o.show(5,5);
  await o.organization.selectOption("unassigned");await o.show(1,5);
  assert.equal(await o.row("fixture-[unassigned]").count(),1);
  await o.search.fill("[");await o.show(1,5); // literal query, not a regex
  await r.getByRole("button",{name:"Create account",exact:true}).waitFor();
  await o.clear.press("Enter");await o.show(5,5);
  assert.equal(await o.organization.inputValue(),"all");assert.deepEqual(await o.requests(),ownerBefore);
  assert.deepEqual(o.errors,[]);assert.deepEqual(o.external,[]);
  console.log("PASS: actual admin/owner account directories, combined literal/role/org filters, row review identity and zero extra network operations.");
} finally {await browser.close()}
