// Mounted real Space/Project switcher keyboard acceptance; synthetic admitted
// groups/projects only. Requires esbuild, app deps, Playwright, Chromium.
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
    import {SpaceSwitcher,ProjectSwitcher} from "./src/AppChrome";
    import theme from "./src/theme";
    const me={id:1,email:"fixture",name:"Fixture",role:"user"};
    const groups=[
      {id:10,org_id:1,name:"North Alpha",scope:"group",created_by:1,member_count:2},
      {id:20,org_id:1,name:"North Beta",scope:"group",created_by:1,member_count:3},
      {id:30,org_id:1,name:"Single Room",scope:"group",created_by:1,member_count:1}
    ];
    const projects=[
      {id:101,group_id:10,name:"Quarterly Plan"},
      {id:102,group_id:10,name:"Plan Archive"},
      {id:103,group_id:10,name:"Research Notes"},
      {id:201,group_id:20,name:"Quarterly Plan"},
      {id:202,group_id:20,name:"Private Beta"},
      {id:301,group_id:30,name:"One Project"}
    ].map(w=>({...w,slug:"fixture-"+w.id,created_by:1}));
    window.switches=[];window.actions=[];window.requests=[];
    // Bounded synthetic traces let a failure distinguish a missed selection
    // from a successful selection followed by an unexpected reopen.
    window.switcherTrace=[];
    for(const type of ["keydown","keyup","input","focusin","click"]){
      document.addEventListener(type,event=>{
        const node=event.target;
        if(!(node instanceof HTMLElement))return;
        const label=node.getAttribute("aria-label");
        const panel=node.closest('[role="dialog"]')?.getAttribute("aria-label");
        if(!panel&&label!=="Switch space"&&label!=="Switch project")return;
        if((type==="keydown"||type==="keyup")&&event.key!=="Enter"&&event.key!=="Space"&&event.key!==" ")return;
        window.switcherTrace.push({type,label,panel,key:event.key??null,
          value:node instanceof HTMLInputElement?node.value.slice(0,80):null});
        if(window.switcherTrace.length>32)window.switcherTrace.shift();
      },true);
    }
    window.fetch=async(url,init)=>{window.requests.push([String(url),init?.method]);throw Error("Unexpected request")};
    function App(){
      const [group,setGroup]=useState(10),[project,setProject]=useState(null);
      const [admitted,setAdmitted]=useState(groups);
      window.revokeGroup=id=>setAdmitted(old=>old.filter(g=>g.id!==id));
      window.forceGroup=id=>{setGroup(id);setProject(null)};
      const props={me,members:[me],myId:1,groups:admitted,workspaces:projects,activeGroupId:group,
        groupName:groups.find(g=>g.id===group)?.name,detail:project?{workspace:projects.find(w=>w.id===project),files:[]}:null,
        onSelectGroup:id=>{window.switches.push(["space",id]);setGroup(id);setProject(null)},
        onSelectWorkspace:id=>{window.switches.push(["project",id]);setProject(id)},
        onNewGroup:()=>window.actions.push("new space"),onNewWorkspace:()=>window.actions.push("new project"),
        renderGroupMenu:g=><button aria-label={"Space actions "+g.name} onClick={()=>window.actions.push(g.id)}>…</button>,
        renderWorkspaceMenu:w=><button aria-label={"Project actions "+w.name} onClick={()=>window.actions.push(w.id)}>…</button>
      };
      return <ChakraProvider theme={theme}><div style={{display:"flex",gap:16,padding:8}}>
        <button>Before switchers</button><SpaceSwitcher {...props}/><ProjectSwitcher {...props}/><button>Elsewhere</button>
      </div></ChakraProvider>;
    }
    createRoot(document.getElementById("root")).render(<App/>);`}
});
const browser=await chromium.launch({headless:true,
  ...(process.env.NODARC_TEST_CHROMIUM?{executablePath:process.env.NODARC_TEST_CHROMIUM}:{})});
let diagnosticPage;
try {
  const page=diagnosticPage=await browser.newPage({viewport:{width:390,height:600},serviceWorkers:"block"});
  const errors=[],network=[];page.on("pageerror",e=>errors.push(e.message));page.setDefaultTimeout(8000);
  await page.route("**/*",route=>{
    if(route.request().isNavigationRequest()&&route.request().url()==="https://switcher.example.invalid/")
      return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
    network.push(route.request().url());return route.abort();
  });
  await page.routeWebSocket("**/*",ws=>ws.close());
  await page.goto("https://switcher.example.invalid/");
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  const before=page.getByRole("button",{name:"Before switchers",exact:true});
  const elsewhere=page.getByRole("button",{name:"Elsewhere",exact:true});
  const spaceTrigger=page.getByRole("button",{name:"Switch space",exact:true});
  const projectTrigger=page.getByRole("button",{name:"Switch project",exact:true});
  const space=page.getByRole("dialog",{name:"Choose a space",exact:true});
  const project=page.getByRole("dialog",{name:"Choose a project",exact:true});
  const spaces=space.getByRole("searchbox",{name:"Filter spaces"});
  const projects=project.getByRole("searchbox",{name:"Filter projects"});
  const choice=(popup,name)=>popup.locator("button[data-switch-choice]").filter({hasText:name});
  const key=k=>page.keyboard.press(k);
  const focus=async el=>assert.ok(await el.evaluate(node=>node===document.activeElement));
  const waitFilterFocus=async label=>page.waitForFunction(label=>
    document.activeElement?.getAttribute("aria-label")===label,label);
  const switches=()=>page.evaluate(()=>window.switches);
  // This is a synthetic external state injection rather than a native
  // gesture. React may commit it after page.evaluate returns. Wait for the
  // visible new scope and cleared project before opening another selector.
  async function forceGroup(id,name){
    await page.evaluate(id=>window.forceGroup(id),id);
    await page.waitForFunction(name=>{
      const space=document.querySelector('button[aria-label="Switch space"]');
      const project=document.querySelector('button[aria-label="Switch project"]');
      return space?.getAttribute("aria-description")==="Current space: "+name &&
        project?.getAttribute("aria-description")===null;
    },name);
  }
  await spaceTrigger.waitFor();
  await key("Tab");await focus(before);await key("Tab");await focus(spaceTrigger);await key("Enter");await space.waitFor();await waitFilterFocus("Filter spaces");await focus(spaces);
  assert.match(await spaces.evaluate(el=>document.getElementById(el.getAttribute("aria-describedby")).textContent),/single matching/);
  await spaces.fill("North");await key("Enter");assert.deepEqual(await switches(),[]);
  const alpha=choice(space,"North Alpha"),beta=choice(space,"North Beta");
  await key("ArrowDown");await focus(alpha);await key("ArrowDown");await focus(beta);
  await key("Home");await focus(alpha);await key("End");await focus(beta);
  await key("ArrowUp");await focus(alpha);await key("ArrowUp");await focus(spaces);
  assert.deepEqual(await switches(),[]);
  await spaces.fill("North Beta");await key("Enter");await space.waitFor({state:"hidden"});
  assert.deepEqual(await switches(),[["space",20]]);
  await waitFilterFocus("Switch space");await focus(spaceTrigger);await key("Enter");await space.waitFor();
  await spaces.fill("absent fixture");await key("ArrowDown");await focus(spaces);
  await key("Enter");assert.deepEqual(await switches(),[["space",20]]);
  await key("Escape");await space.waitFor({state:"hidden"});await waitFilterFocus("Switch space");
  await projectTrigger.focus();await key("Enter");await project.waitFor();await waitFilterFocus("Filter projects");await focus(projects);
  // Research Notes is in a different space and must not participate.
  await projects.fill("Research");assert.equal(await project.locator("button[data-switch-choice]").count(),0);
  await key("Enter");assert.deepEqual(await switches(),[["space",20]]);
  await projects.fill("Private");await key("Enter");await project.waitFor({state:"hidden"});
  assert.deepEqual(await switches(),[["space",20],["project",202]]);
  await projectTrigger.focus();await key("Enter");await project.waitFor();await waitFilterFocus("Filter projects");
  await projects.fill("Private");await forceGroup(10,"North Alpha");
  await project.waitFor({state:"hidden"});assert.deepEqual(await switches(),[["space",20],["project",202]]);
  await projectTrigger.focus();await key("Enter");await project.waitFor();await waitFilterFocus("Filter projects");assert.equal(await projects.inputValue(),"");
  await projects.fill("Plan");await key("Enter");assert.deepEqual(await switches(),[["space",20],["project",202]]);
  const quarterly=choice(project,"Quarterly Plan"),archive=choice(project,"Plan Archive");
  await key("ArrowDown");await focus(quarterly);
  // The ancillary action remains reachable by Tab; arrows there do not
  // hijack the user's intended menu-control focus.
  await key("Tab");const ancillary=project.getByRole("button",{name:"Project actions Quarterly Plan"});
  await focus(ancillary);await key("ArrowDown");await focus(ancillary);
  await key("Shift+Tab");await focus(quarterly);await key("End");await focus(archive);await key("Space");
  await project.waitFor({state:"hidden"});assert.deepEqual(await switches(),[["space",20],["project",202],["project",102]]);
  await forceGroup(30,"Single Room");await projectTrigger.focus();await key("Enter");await project.waitFor();await waitFilterFocus("Filter projects");
  // Verify that the injected group is really the one being tested, then
  // keep both original Enter actions (unfiltered and immediately after fill).
  await choice(project,"One Project").waitFor();
  assert.equal(await project.locator("button[data-switch-choice]").count(),1);
  assert.equal(await projects.inputValue(),"");
  // A single visible choice with no typed filter is not an implicit pick.
  await key("Enter");assert.deepEqual(await switches(),[["space",20],["project",202],["project",102]]);
  await projects.fill("One Project");await key("Enter");await project.waitFor({state:"hidden"});
  assert.deepEqual(await switches(),[["space",20],["project",202],["project",102],["project",301]]);
  // Closing a Project explicitly restores its own trigger before any later
  // focus operation. Reopening Space immediately must not lose focus to a
  // delayed Project restoration.
  await focus(projectTrigger);
  // A roster refresh that removes a currently filtered space must not
  // leave behind a hidden or stale Enter selection.
  await spaceTrigger.focus();await focus(spaceTrigger);await key("Enter");await space.waitFor();await waitFilterFocus("Filter spaces");
  await page.evaluate(()=>new Promise(requestAnimationFrame));await focus(spaces);
  assert.equal(await projectTrigger.getAttribute("aria-expanded"),"false");
  assert.equal(await spaceTrigger.getAttribute("aria-expanded"),"true");
  await spaces.fill("North Beta");await choice(space,"North Beta").waitFor();
  await page.evaluate(()=>window.revokeGroup(20));assert.equal(await choice(space,"North Beta").count(),0);
  await key("Enter");assert.deepEqual(await switches(),[["space",20],["project",202],["project",102],["project",301]]);
  await key("Escape");await space.waitFor({state:"hidden"});

  // Reverse Tab first reaches the previous popup control, then the trigger.
  // It must close there without cancelling Tab or taking focus from the next
  // outside control. The closed popup cannot supply invisible tab stops.
  async function backwardsExit(trigger,popup,filter,label,newLabel,previous){
    await trigger.focus();await key("Enter");await popup.waitFor();await waitFilterFocus(label);await focus(filter);
    await key("Shift+Tab");await focus(popup.getByRole("button",{name:newLabel,exact:true}));
    await key("Shift+Tab");await focus(trigger);await popup.waitFor({state:"hidden"});
    assert.equal(await trigger.getAttribute("aria-expanded"),"false");
    await key("Shift+Tab");await focus(previous);await popup.waitFor({state:"hidden"});
  }
  for(const width of [390,320,1280]){
    await page.setViewportSize({width,height:600});
    await backwardsExit(spaceTrigger,space,spaces,"Filter spaces","+ New group",before);
    await backwardsExit(projectTrigger,project,projects,"Filter projects","+ New project",spaceTrigger);

    // Focus can also return to a trigger through a non-Tab move (e.g. an
    // assistive focus command). Leaving the trigger must close the boundary.
    await spaceTrigger.focus();await key("Enter");await space.waitFor();await waitFilterFocus("Filter spaces");
    await spaceTrigger.focus();await focus(spaceTrigger);
    assert.equal(await spaceTrigger.getAttribute("aria-expanded"),"true");
    await key("Shift+Tab");await focus(before);await space.waitFor({state:"hidden"});
    assert.equal(await spaceTrigger.getAttribute("aria-expanded"),"false");

    // Normal pointer-toggle and forward Tab behavior still work.
    await spaceTrigger.focus();await key("Enter");await space.waitFor();await waitFilterFocus("Filter spaces");
    await spaceTrigger.click();await space.waitFor({state:"hidden"});
    assert.equal(await spaceTrigger.getAttribute("aria-expanded"),"false");
    await projectTrigger.focus();await key("Enter");await project.waitFor();await waitFilterFocus("Filter projects");
    await key("ArrowDown");await focus(choice(project,"One Project"));
    await key("Tab");await focus(project.getByRole("button",{name:"Project actions One Project",exact:true}));
    await key("Tab");await focus(elsewhere);await project.waitFor({state:"hidden"});
    assert.equal(await projectTrigger.getAttribute("aria-expanded"),"false");
  }
  assert.deepEqual(await switches(),[["space",20],["project",202],["project",102],["project",301]]);
  assert.deepEqual(await page.evaluate(()=>window.actions),[]);
  assert.deepEqual(await page.evaluate(()=>window.requests),[]);assert.deepEqual(network,[]);assert.deepEqual(errors,[]);
  console.log("Passed: actual space/project filters, visible-only Enter, native arrow focus, ancillary Tab, scope change reset, explicit selection, and reverse/forward focus exit at 320/390/1280px.");
} catch (error) {
  // The fixture is entirely synthetic. Report bounded focus/visibility state
  // on an actual failure, without DOM contents or any user records.
  if (diagnosticPage) {
    const state=await diagnosticPage.evaluate(()=>{
      const active=document.activeElement;
      const describe=node=>node?{
        tag:node.tagName,label:node.getAttribute("aria-label"),
        role:node.getAttribute("role"),expanded:node.getAttribute("aria-expanded"),
        scope:node.getAttribute("aria-description")
      }:null;
      const panels=["Choose a space","Choose a project"].map(label=>{
        const el=document.querySelector(`[role="dialog"][aria-label="${label}"]`);
        const parent=el?.parentElement;
        const style=el?getComputedStyle(el):null,outer=parent?getComputedStyle(parent):null;
        const search=el?.querySelector('input[type="search"]');
        const rows=el?.querySelectorAll('button[data-switch-choice]');
        return {label,display:style?.display,visibility:style?.visibility,opacity:style?.opacity,
          parentDisplay:outer?.display,parentVisibility:outer?.visibility,
          query:search?.value?.slice(0,80),choiceCount:rows?.length,
          choices:[...rows??[]].slice(0,8).map(row=>row.textContent?.slice(0,100))};
      });
      return {active:describe(active),hasFocus:document.hasFocus(),
        triggers:["Switch space","Switch project"].map(label=>describe(document.querySelector(`button[aria-label="${label}"]`))),
        panels,switches:window.switches?.slice(-12),trace:window.switcherTrace?.slice(-16)};
    }).catch(()=>null);
    console.error("Synthetic switcher failure state:",JSON.stringify(state));
  }
  throw error;
} finally {await browser.close()}
