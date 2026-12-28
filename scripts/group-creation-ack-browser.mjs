// Opt-in mounted acknowledgement regression. NODE_PATH: app dependencies,
// esbuild, Playwright Core; NODARC_TEST_CHROMIUM: local Chromium binary.
// Ordinary actor uses real WorkspaceApp space picker; root mounts the same
// group creation dialog directly. All data/requests are synthetic.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url),root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const {build}=require("esbuild"),{chromium}=require("playwright-core");
const packages=dirname(dirname(require.resolve("react/package.json")));
const bundle=contents=>build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",nodePaths:[packages],
  define:{"process.env.NODE_ENV":'"production"',"import.meta.env.BASE_URL":'"/"'},
  stdin:{loader:"jsx",resolveDir:root,contents},
  plugins:[{name:"unused-editor-and-chat-transport",setup(b){
    b.onResolve({filter:/^\.\/(EditorPane|editorThemes|crypto)$/},a=>({path:a.path,namespace:"qa"}));
    b.onLoad({filter:/.*/,namespace:"qa"},({path})=>({
      contents:path==="./crypto"?`export class FetchError extends Error {constructor(message,status){super(message);this.status=status}}
        export async function encFetch(path,init={}) {const r=await fetch(path,{...init,body:init.body&&JSON.stringify(init.body)});if(!r.ok)throw new FetchError("Synthetic refusal",r.status);return r.json()}
        export async function getSession(){throw Error("Unused fixture socket")}
        export function resetSession(){} export async function wsSeal(){throw Error("Unused fixture socket")} export async function wsOpen(){throw Error("Unused fixture socket")}`
        :path==="./editorThemes"?'export const EDITOR_THEMES=[], SWATCHES={}, useEditorThemeId=()=>["default"], registerThemes=()=>{}, resolveMonacoTheme=()=>"vs"'
        :'export default function EditorPane(){return null}'
    }));
  }}]
});
const ordinary=await bundle(`
  import "./tests/fixtures/workspace-navigation.jsx";
  const before=window.fetch, additions=[], attempts=[];
  const original={id:1,email:"navigation-member@example.invalid",name:"Fixture Member",role:"user",mfa:false};
  const peer={id:2,email:"navigation-peer@example.invalid",name:"Peer Example",role:"user",mfa:false};
  let actor=original, mode="swap-before", changeAfterList=false;
  const json=(body,status=200)=>new Response(JSON.stringify(body),{status});
  window.groupFixture={attempts,mode:value=>{mode=value;actor=original;}};
  window.fetch=async(input,init={})=>{
    const url=new URL(typeof input==="string"?input:input.url,location.href), method=init.method??"GET";
    if(url.pathname==="/api/me")return json(actor);
    if(url.pathname==="/api/org"){
      const response=await before(input,init), data=await response.json();data.groups.push(...additions);
      // The original actor remains in this otherwise identical org roster.
      if(changeAfterList&&url.search===""){changeAfterList=false;actor=peer;}
      return json(data);
    }
    if(url.pathname==="/api/groups"&&method==="POST"){
      const {name,scope}=JSON.parse(init.body);
      if(url.searchParams.get("org")!=="5"||!(init.signal instanceof AbortSignal)||init.redirect!=="error")throw Error("Invalid create route");
      const group={id:90+attempts.length,org_id:5,name,scope,created_by:1};
      attempts.push(group);additions.push(group);
      if(mode==="swap-before")actor=peer;
      if(mode==="swap-after")changeAfterList=true;
      return json({group});
    }
    return before(input,init);
  };
`);
const owned=await bundle(`
  import React,{useState} from "react";import {createRoot} from "react-dom/client";import {ChakraProvider} from "@chakra-ui/react";
  import NewGroupDialog from "./src/NewGroupDialog";
  import {getOrg} from "./src/api";
  const actor={email:"fixture-root",name:"Owner",role:"root",mfa:false};
  const scope={orgId:5,actorId:null,email:actor.email,role:"root"};
  let ownerView=false,creatorMatches=false,ack=null;
  const attempts=[],selected=[];
  window.groupFixture={attempts,selected,owner:()=>{ownerView=true},matchCreator:()=>{creatorMatches=true}};
  const json=body=>new Response(JSON.stringify(body));
  window.fetch=async(input,init={})=>{
    const url=new URL(typeof input==="string"?input:input.url,location.href),method=init.method??"GET";
    if(url.pathname==="/api/me")return json(actor);
    if(url.pathname==="/api/org")return json({org:{id:5},isOwner:ownerView,members:[],workspaces:[],
      groups:ack?[{...ack,created_by:creatorMatches?99:77}]:[]});
    if(url.pathname==="/api/groups"&&method==="POST"){
      if(url.searchParams.get("org")!=="5")throw Error("Wrong owner org");
      const {name,scope}=JSON.parse(init.body);ack={id:100,org_id:5,name,scope,created_by:99};attempts.push(ack);
      return json({group:ack});
    }
    throw Error("Unexpected root fixture request");
  };
  function App(){const [open,setOpen]=useState(true);return <><button onClick={()=>setOpen(true)}>Open group creation</button>
    {open&&<NewGroupDialog scope={scope} close={()=>setOpen(false)} refresh={()=>getOrg(5)}
      select={id=>selected.push(id)}/>}</>}
  createRoot(document.getElementById("root")).render(<ChakraProvider><App/></ChakraProvider>);
`);
const browser=await chromium.launch({headless:true,executablePath:process.env.NODARC_TEST_CHROMIUM});
try {
  async function mount(output,url,width) {
    const page=await browser.newPage({viewport:{width,height:840},serviceWorkers:"block"}),errors=[],unexpected=[];
    page.setDefaultTimeout(14000);
    page.on("pageerror",error=>errors.push(error.message));
    await page.route("**/*",route=>{
      if(route.request().url()===url&&route.request().isNavigationRequest())return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
      if(route.request().url()===new URL("/favicon.svg",url).href)return route.fulfill({contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg"/>'});
      unexpected.push(route.request().url());return route.abort();
    });
    await page.routeWebSocket("**/*",ws=>ws.close());await page.goto(url);await page.addScriptTag({content:output.outputFiles[0].text});
    return{page,errors,unexpected,attempts:()=>page.evaluate(()=>window.groupFixture.attempts)};
  }
  const f=await mount(ordinary,"https://navigation.example.invalid/north-quarterly-plan",1280),p=f.page;
  await p.getByText("north-quarterly-plan.txt",{exact:true}).waitFor();
  const space=p.getByRole("button",{name:"Switch space",exact:true});
  const dialog=p.getByRole("alertdialog",{name:"New group",exact:true});
  async function createGroup(name) {
    await space.click();await p.getByRole("button",{name:"+ New group",exact:true}).click();
    await dialog.getByRole("textbox",{name:"Name"}).fill(name);
    await dialog.getByRole("button",{name:"Create",exact:true}).click();
  }
  const stale=async()=>{
    await dialog.getByText(/No group was opened/).waitFor();
    assert.equal(await dialog.getByRole("button",{name:"Refresh group list",exact:true}).count(),0);
    assert.equal(await p.locator('[aria-label="Switch space"]').getAttribute("aria-description"),"Current space: North space");
    await dialog.getByRole("button",{name:"Close",exact:true}).click();await dialog.waitFor({state:"hidden"});
  };
  await createGroup("First group");await stale();assert.equal((await f.attempts()).length,1);
  await p.evaluate(()=>window.groupFixture.mode("swap-after"));
  await createGroup("Second group");await stale();assert.equal((await f.attempts()).length,2);
  await p.evaluate(()=>window.groupFixture.mode("valid"));
  await createGroup("Verified group");await dialog.waitFor({state:"hidden"});
  await p.waitForFunction(()=>document.querySelector('[aria-label="Switch space"]')?.getAttribute("aria-description")==="Current space: Verified group");
  assert.equal((await f.attempts()).length,3);assert.deepEqual(f.errors,[]);assert.deepEqual(f.unexpected,[]);await p.close();

  const r=await mount(owned,"https://owner-group.example.invalid/",390),o=r.page;
  const modal=o.getByRole("alertdialog",{name:"New group",exact:true});
  const select=()=>o.evaluate(()=>window.groupFixture.selected);
  await modal.getByRole("textbox",{name:"Name"}).fill("Owner group");
  await modal.getByRole("button",{name:"Create",exact:true}).click();await modal.waitFor({state:"hidden"});
  assert.deepEqual(await r.attempts(),[]);assert.deepEqual(await select(),[]);
  await o.evaluate(()=>window.groupFixture.owner());await o.getByRole("button",{name:"Open group creation"}).click();
  await modal.getByRole("textbox",{name:"Name"}).fill("Owner group");
  await modal.getByRole("button",{name:"Create",exact:true}).click();
  await modal.getByText(/current list could not confirm that exact group/).waitFor();
  assert.equal((await r.attempts()).length,1);assert.deepEqual(await select(),[]);
  await o.evaluate(()=>window.groupFixture.matchCreator());
  await modal.getByRole("button",{name:"Refresh group list",exact:true}).click();await modal.waitFor({state:"hidden"});
  assert.equal((await r.attempts()).length,1);assert.deepEqual(await select(),[100]);
  assert.deepEqual(r.errors,[]);assert.deepEqual(r.unexpected,[]);
  console.log("PASS: actual space picker and owner dialog, same-roster actor swaps, no stale opening or replay, exact owner-view creator proof.");
} finally {await browser.close()}
