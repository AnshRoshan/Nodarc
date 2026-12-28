// Opt-in mounted admin/owner role review, synthetic requests and accounts only.
// NODE_PATH: app dependencies, esbuild, Playwright Core; NODARC_TEST_CHROMIUM:
// local Chromium binary. Uses actual Settings and OwnerApp. Owner's unrelated
// workspace editor is stubbed; all account operations run unchanged.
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
    const target={id:2,email:"fixture-member",name:"Member",role:"user",org_id:7,org_name:"Team"};
    const other={id:3,email:"fixture-other",name:"Other",role:"user",org_id:8,org_name:"Elsewhere"};
    const actingRoot=new URLSearchParams(location.search).get("role")==="root";
    const me=actingRoot?{email:"fixture-owner",role:"root",name:"Owner",mfa:false}:manager;
    const users=actingRoot?[manager,target,other]:[manager,target], mutations=[];
    let lose=false;
    window.roleFixture={mutations,renameTarget:()=>{target.name="Renamed member"},loseNext:()=>{lose=true}};
    const json=(body,status=200)=>new Response(JSON.stringify(body),{status});
    window.fetch=async(input,init={})=>{
      const url=new URL(typeof input==="string"?input:input.url,location.href),path=url.pathname;
      const method=init.method||"GET";
      if(path==="/api/me")return json(me);
      if(path==="/api/admin/users"&&method==="GET")return json({users});
      if(path==="/api/admin/orgs")return json({orgs:[{id:7,name:"Team",slug:"team",members:2,workspaces:1},{id:8,name:"Elsewhere",slug:"elsewhere",members:1,workspaces:0}]});
      if(path==="/api/admin/storage")return json(null);
      if(path==="/api/audit")return json({entries:[]});
      if(path==="/api/admin/audit")return json({enabled:false,rows:0});
      if(/^\\/api\\/admin\\/users\\/\\d+$/.test(path)&&method==="POST"){
        const id=Number(path.split("/").at(-1)),patch=JSON.parse(init.body),account=users.find(u=>u.id===id);
        if(!account||!["user","admin"].includes(patch.role)||Object.keys(patch).length!==1||init.cache!=="no-store"||
          init.credentials!=="same-origin"||init.redirect!=="error"||!(init.signal instanceof AbortSignal))throw Error("Invalid fixture role mutation");
        mutations.push([id,patch.role]);account.role=patch.role;
        if(lose){lose=false;return json({},503)}return json({ok:true});
      }
      throw Error("Unexpected fixture request: "+method+" "+path);
    };
    const App=actingRoot?OwnerApp:Settings;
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
    const origin="https://role.example.invalid";
    await page.route("**/*",route=>{
      const u=route.request().url();
      if(u===origin+"/?role="+role&&route.request().isNavigationRequest())
        return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root" style="display:flex;height:100vh"></div>'});
      if(u===origin+"/favicon.svg")return route.fulfill({contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg"/>'});
      external.push(u);return route.abort();
    });
    await page.goto(origin+"/?role="+role);await page.addScriptTag({content:outputFiles[0].text});
    return{page,errors,external,mutations:()=>page.evaluate(()=>window.roleFixture.mutations)};
  }
  const admin=await mount("admin",390),p=admin.page;
  await p.getByRole("button",{name:"Org members",exact:true}).click();
  const select=p.getByRole("combobox",{name:"Role for fixture-member",exact:true});
  const review=p.getByRole("alertdialog",{name:"Review account role change",exact:true});
  await select.selectOption("admin");await review.getByText(/current sessions will be revoked/).waitFor();
  assert.deepEqual(await admin.mutations(),[]);
  await review.getByRole("button",{name:"Cancel",exact:true}).press("Enter");await review.waitFor({state:"hidden"});
  assert.equal(await select.inputValue(),"user");assert.deepEqual(await admin.mutations(),[]);
  await select.selectOption("admin");
  await p.evaluate(()=>window.roleFixture.renameTarget());await review.getByRole("button",{name:"Change role",exact:true}).click();
  await review.getByText(/No change request was sent/).waitFor();assert.deepEqual(await admin.mutations(),[]);
  await review.getByRole("button",{name:"Close",exact:true}).click();await review.waitFor({state:"hidden"});
  await p.getByText("Renamed member",{exact:true}).waitFor();
  await select.selectOption("admin");await p.evaluate(()=>window.roleFixture.loseNext());
  await review.getByRole("button",{name:"Change role",exact:true}).click();
  await review.getByText(/Role change was not confirmed/).waitFor();
  assert.deepEqual(await admin.mutations(),[[2,"admin"]]);
  await review.getByRole("button",{name:"Refresh current role",exact:true}).click();
  await review.getByText(/Current role: Organization admin. This does not confirm/).waitFor();
  assert.deepEqual(await admin.mutations(),[[2,"admin"]]);
  await review.getByRole("button",{name:"Close",exact:true}).click();await review.waitFor({state:"hidden"});
  await p.waitForFunction(()=>document.querySelector('[aria-label="Role for fixture-member"]')?.value==="admin");
  assert.deepEqual(admin.errors,[]);assert.deepEqual(admin.external,[]);await p.close();

  const owner=await mount("root",1280),o=owner.page;
  await o.getByRole("tab",{name:/Accounts/}).first().click();
  const ownerSelect=o.getByRole("combobox",{name:"Role for fixture-other",exact:true});
  const ownerReview=o.getByRole("alertdialog",{name:"Review account role change",exact:true});
  await ownerSelect.selectOption("admin");await ownerReview.getByText("Organization: Elsewhere",{exact:true}).waitFor();
  assert.deepEqual(await owner.mutations(),[]);
  await ownerReview.getByRole("button",{name:"Change role",exact:true}).press("Enter");
  await ownerReview.waitFor({state:"hidden"});
  await o.waitForFunction(()=>document.querySelector('[aria-label="Role for fixture-other"]')?.value==="admin");
  assert.deepEqual(await owner.mutations(),[[3,"admin"]]);assert.deepEqual(owner.errors,[]);assert.deepEqual(owner.external,[]);
  console.log("PASS: actual org-admin Settings and owner Accounts role controls, explicit confirmation, stale review, uncertain write read-only recovery.");
} finally {await browser.close()}
