// Mounted notification inbox keyboard/focus regression with synthetic
// admitted overview snapshots. No server, account, notification permission,
// or real messages are used. Requires esbuild, app deps, Playwright, Chromium.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url);
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const {build}=require("esbuild");
const bundle=await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"'},
  stdin:{resolveDir:root,loader:"jsx",contents:`
    import React,{useLayoutEffect,useRef,useState} from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import NotificationCenter from "./src/NotificationCenter";
    import theme from "./src/theme";
    const me={id:1,email:"fixture-own",name:"Fixture Own",role:"user"};
    const peer={id:2,email:"fixture-peer",name:"Fixture Peer",role:"user"};
    const members=[me,peer], snapshot=(group,id,n,body)=>({
      gs:null,dms:[],gss:[{group_id:group,last_id:id,unread:n,body,last_sender:2,at:1700000000}]
    });
    window.navigations=[];window.requests=[];
    window.transitions={started:0,committed:0,pending:0};
    window.fetch=async(url,init)=>{window.requests.push([String(url),init?.method]);throw Error("Unexpected request")};
    function App(){
      const [data,setData]=useState(snapshot(10,101,12,"First fixture"));
      const [viewing,setViewing]=useState(null);
      const [scope,setScope]=useState(1);
      const [transition,setTransition]=useState(0),pending=useRef(new Map());
      // Inject accepted synthetic snapshots using normal React scheduling.
      // Await the parent layout commit, not setState's immediate return.
      // The mounted NotificationCenter has received the new props at this
      // boundary; its immediate post-commit privacy/focus checks follow.
      function commit(update){
        const id=++window.transitions.started;
        return new Promise(resolve=>{
          pending.current.set(id,resolve);
          window.transitions.pending=pending.current.size;
          update();
          setTransition(id);
        });
      }
      useLayoutEffect(()=>{
        window.transitions.committed=transition;
        for(const [id,resolve] of pending.current)if(id<=transition){
          pending.current.delete(id);resolve(id);
        }
        window.transitions.pending=pending.current.size;
      },[transition]);
      window.setOverview=value=>commit(()=>setData(value));
      window.switchScope=()=>commit(()=>{setScope(s=>s+1);setData({gs:null,gss:[],dms:[]});setViewing(null)});
      window.revoke=()=>commit(()=>setData({gs:null,dms:[],gss:[]}));
      window.unavailable=()=>commit(()=>setData(null));
      window.refresh=()=>commit(()=>setData(old=>old?{...old}:old));
      window.next=(group,id,n,body)=>commit(()=>setData(snapshot(group,id,n,body)));
      window.view=key=>commit(()=>setViewing(key));
      return <ChakraProvider theme={theme}><div style={location.hash==="#rail"?{position:"absolute",bottom:8,left:8,display:"flex"}:{display:"flex",justifyContent:"flex-end"}}>
        <NotificationCenter key={scope} me={me} members={members} overview={data} viewingKey={viewing}
          onNavigate={target=>window.navigations.push(target)}/>
        <button>Elsewhere</button>
      </div></ChakraProvider>;
    }
    createRoot(document.getElementById("root")).render(<App/>);`}
});
if (process.argv.includes("--bundle-only")) {
  console.log(`Compiled mounted inbox fixture (${bundle.outputFiles[0].text.length} chars); browser not run.`);
  process.exit(0);
}
const {chromium}=require("playwright");
const browser=await chromium.launch({headless:true,
  ...(process.env.NODARC_TEST_CHROMIUM?{executablePath:process.env.NODARC_TEST_CHROMIUM}:{})});
async function setup(width, touch = false, rail = false) {
  const page=await browser.newPage({viewport:{width,height:600},hasTouch:touch,serviceWorkers:"block"});
  page.setDefaultTimeout(6000);
  const errors=[],network=[];page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
    if(route.request().isNavigationRequest()&&route.request().url()==="https://inbox.example.invalid/")
      return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
    network.push(route.request().url());return route.abort();
  });
  await page.routeWebSocket("**/*",ws=>ws.close());
  await page.goto("https://inbox.example.invalid/"+(rail?"#rail":""));
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  return {page,errors,network};
}
try {
  const {page,errors,network}=await setup(390);
  const trigger=page.getByRole("button",{name:"Notifications",exact:true});
  const popup=page.getByRole("dialog",{name:"Notifications",exact:true});
  const close=popup.getByRole("button",{name:"Close notifications",exact:true});
  const clear=popup.getByRole("button",{name:"Clear notifications",exact:true});
  const filter=popup.getByRole("checkbox",{name:"Mentions only",exact:true});
  const entry=label=>popup.getByRole("button",{name:new RegExp(label)});
  const key=k=>page.keyboard.press(k);
  // Chakra initial/return focus may settle on the animation frame. Keep the
  // exact focus destination assertion rather than relying on a fixed delay.
  const focused=async loc=>{
    const handle=await loc.elementHandle();
    await page.waitForFunction(el=>el===document.activeElement,handle);
  };
  const tabToEntry=async label=>{
    const target=entry(label);
    let phase="synthetic row readiness";
    try {
      // window.next schedules an ordinary React overview update. The inbox
      // derives its saved row in a layout effect after that overview commits.
      // Establish the row exists before testing its real native Tab order.
      await target.waitFor({state:"visible"});
      await focused(close);
      phase="Tab to filter";
      await key("Tab");await focused(filter);
      phase="Tab to admitted row";
      await key("Tab");await focused(target);
    } catch(error) {
      // Diagnostics only after a failed assertion. No content, bodies, IDs,
      // requests or DOM markup. Keep the original keyboard failure intact.
      const state=await page.evaluate(()=>{
        const popup=document.querySelector('[role="dialog"][aria-label="Notifications"]');
        const trigger=document.querySelector('button[aria-label="Notifications"]');
        const active=document.activeElement,style=popup?getComputedStyle(popup):null;
        return {expanded:trigger?.getAttribute("aria-expanded"),display:style?.display,
          visibility:style?.visibility,opacity:style?.opacity,activeTag:active?.tagName,
          activeRole:active?.getAttribute("role"),activeInPopup:!!popup&&popup.contains(active),
          activeIsCheckbox:active instanceof HTMLInputElement&&active.type==="checkbox",
          activeIsTrigger:active===trigger};
      }).catch(()=>null);
      console.error("Synthetic inbox keyboard failure",JSON.stringify({phase,state,
        targetVisible:await target.isVisible().catch(()=>false)}));
      throw error;
    }
  };
  const description=()=>trigger.evaluate(el=>el.getAttribute("aria-describedby")?.split(/\s+/)
    .map(id=>document.getElementById(id)?.textContent.trim()).filter(Boolean).join(" "));
  const navigations=()=>page.evaluate(()=>window.navigations);
  await trigger.waitFor();
  assert.match(await description(),/12 unread messages/);
  assert.equal(await trigger.getByText("9+",{exact:true}).getAttribute("aria-hidden"),"true");
  await key("Tab");await focused(trigger);await key("Enter");
  await popup.waitFor();await focused(close);
  await tabToEntry("First fixture");
  await page.evaluate(()=>window.revoke());
  assert.equal(await entry("First fixture").count(),0);await focused(close);
  assert.match(await description(),/0 unread messages/);
  assert.deepEqual(await navigations(),[]);
  await page.evaluate(()=>window.next(20,201,3,"Clear fixture"));
  await entry("Clear fixture").waitFor();
  await key("Shift+Tab");await focused(clear);
  assert.match(await clear.evaluate(el=>document.getElementById(el.getAttribute("aria-describedby")).textContent),/without marking messages read/);
  await key("Enter");await focused(close);
  await popup.getByText("No saved notifications",{exact:true}).waitFor();
  assert.match(await description(),/3 unread messages/);
  await page.evaluate(()=>window.refresh());assert.equal(await entry("Clear fixture").count(),0);
  assert.deepEqual(await navigations(),[]);
  await page.evaluate(()=>window.next(20,202,4,"Viewing fixture"));
  await entry("Viewing fixture").waitFor();await tabToEntry("Viewing fixture");
  await page.evaluate(()=>window.view("g:20"));await focused(close);
  assert.equal(await entry("Viewing fixture").count(),0);assert.match(await description(),/0 unread messages/);
  assert.deepEqual(await navigations(),[]);
  // If every admitted summary goes away, the current focus remains usable.
  await page.evaluate(()=>window.unavailable());
  await popup.getByText("Notifications unavailable",{exact:true}).waitFor();
  assert.match(await description(),/Unavailable/i);await focused(close);
  // Explicitly close by keyboard, then reopen and explicitly select a valid
  // notification. No other action navigates or marks anything read.
  await key("Space");await popup.waitFor({state:"hidden"});await focused(trigger);
  await page.evaluate(()=>window.next(30,301,1,"Navigate fixture"));
  await key("Enter");await popup.waitFor();await focused(close);await tabToEntry("Navigate fixture");
  await key("Enter");await popup.waitFor({state:"hidden"});
  assert.deepEqual(await navigations(),[{kind:"group",groupId:30}]);
  await focused(trigger);await key("Enter");await popup.waitFor();await key("Escape");
  await popup.waitFor({state:"hidden"});await focused(trigger);
  await page.evaluate(()=>window.next(40,401,1,"Leave inbox fixture"));
  await key("Enter");await popup.waitFor();await focused(close);await tabToEntry("Leave inbox fixture");
  await key("Tab");await popup.waitFor({state:"hidden"});
  const elsewhere=page.getByRole("button",{name:"Elsewhere",exact:true});await focused(elsewhere);
  await page.evaluate(()=>window.revoke());await focused(elsewhere);
  assert.deepEqual(await navigations(),[{kind:"group",groupId:30}]);
  assert.deepEqual(await page.evaluate(()=>window.requests),[]);assert.deepEqual(network,[]);assert.deepEqual(errors,[]);
  const committed=await page.evaluate(()=>window.transitions);
  assert.ok(committed.started>0,"synthetic transitions were exercised");
  assert.deepEqual(committed,{started:committed.started,committed:committed.started,pending:0},
    "all injected overview/view state transitions acknowledged a real commit");
  await page.close();
  console.log("Passed: accessible count, keyboard inbox close/clear, focus recovery for pruned/read events, explicit navigation and zero network/implicit actions.");

  for (const width of [320,390,1280]) {
    const touch=width<768;
    const {page,errors,network}=await setup(width,touch,touch);
    const trigger=page.getByRole("button",{name:"Notifications",exact:true});
    const popup=page.getByRole("dialog",{name:"Notifications",exact:true});
    const close=popup.getByRole("button",{name:"Close notifications",exact:true});
    const clear=popup.getByRole("button",{name:"Clear notifications",exact:true});
    const filter=popup.getByRole("checkbox",{name:"Mentions only",exact:true});
    const entry=label=>popup.getByRole("button",{name:new RegExp(label)});
    const description=()=>trigger.evaluate(el=>el.getAttribute("aria-describedby")?.split(/\s+/)
      .map(id=>document.getElementById(id)?.textContent.trim()).filter(Boolean).join(" "));
    const group=(group_id,last_id,unread,body)=>({group_id,last_id,unread,body,last_sender:2,at:1700000000});
    const mentioned=group(50,501,1,"Mention fixture @fixture-own");
    const broadcast=group(60,601,2,"Broadcast fixture @everyone");
    const normal=group(70,701,3,"Ordinary group fixture");
    const dm={peer_id:2,last_id:801,unread:2,body:"Ordinary DM fixture",last_sender:2,at:1700000000};
    const set= (gss,dms)=>page.evaluate(value=>window.setOverview(value),{gs:null,gss,dms});
    const nav=()=>page.evaluate(()=>window.navigations);
    const focused=async node=>{const handle=await node.elementHandle();await page.waitForFunction(el=>el===document.activeElement,handle);};
    const key=k=>page.keyboard.press(k);
    const toggle=async()=>{
      if(touch) await filter.locator("..").tap();
      else {await filter.focus();await key("Space");}
    };

    await trigger.waitFor();await set([mentioned,broadcast,normal],[dm]);
    await trigger.click();await popup.waitFor();
    await popup.getByText("4 of 4 saved",{exact:true}).waitFor();
    assert.equal(await filter.isChecked(),false);
    assert.match(await description(),/8 unread messages/);
    // Actual open popover and touch target must fit the narrow viewport,
    // including the bottom-left rail placement used by the workspace.
    // Chakra's PopoverTransition scales from .95 to 1 during entrance.
    // Fit alone can be true while descendants still have scaled hit boxes.
    // Wait for the actual open animation to settle, without waiting for the
    // target size assertion itself or relying on a fixed delay.
    await page.waitForFunction(()=>{
      const el=document.querySelector('[role="dialog"][aria-label="Notifications"]');
      if(!el)return false;
      const style=getComputedStyle(el),r=el.getBoundingClientRect();
      const unscaled=style.transform==="none"||new DOMMatrixReadOnly(style.transform).isIdentity;
      return unscaled && Number(style.opacity)===1 && style.visibility==="visible" &&
        r.width>0 && r.height>0 && r.left>=-1 && r.top>=-1 &&
        r.right<=innerWidth+1 && r.bottom<=innerHeight+1;
    });
    const label=filter.locator(".."),rect=await label.boundingBox();
    const hit=await label.evaluate(el=>{
      const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
      const target=document.elementFromPoint(x,y);
      return {cssMinHeight:parseFloat(getComputedStyle(el).minHeight),height:r.height,width:r.width,
        labelHit:!!target&&el.contains(target)};
    });
    const minimum=touch?44:32;
    assert.ok(hit.cssMinHeight>=minimum,`filter CSS target at ${width}: ${JSON.stringify(hit)}`);
    assert.ok(rect && rect.height>=minimum && rect.width>=minimum,
      `filter hit area at ${width}: ${JSON.stringify({rect,hit})}`);
    assert.equal(hit.labelHit,true,`filter center is physically reachable at ${width}: ${JSON.stringify(hit)}`);
    assert.match(await filter.evaluate(el=>document.getElementById(el.getAttribute("aria-describedby")).textContent),
      /saved message previews, not full history/);
    await toggle();
    await popup.getByText("2 of 4 saved",{exact:true}).waitFor();
    assert.equal(await filter.isChecked(),true);
    await entry("Mention fixture").waitFor();await entry("Broadcast fixture").waitFor();
    assert.equal(await entry("Ordinary group fixture").count(),0);
    assert.equal(await entry("Ordinary DM fixture").count(),0);
    assert.equal(await clear.count(),0,"filtered view cannot clear hidden entries");
    assert.match(await description(),/8 unread messages/);
    assert.deepEqual(await nav(),[]);
    await filter.focus();await key("Tab");await focused(entry("Mention fixture"));
    // A revoked focus target is pruned even while filtering.
    await set([broadcast,normal],[dm]);await entry("Mention fixture").waitFor({state:"detached"});await focused(close);
    assert.match(await description(),/7 unread messages/);
    await set([normal],[dm]);
    await popup.getByText("No saved mentions",{exact:true}).waitFor();
    await popup.getByText("0 of 2 saved",{exact:true}).waitFor();
    assert.match(await description(),/5 unread messages/);
    assert.deepEqual(await nav(),[]);
    await toggle();await popup.getByText("2 of 2 saved",{exact:true}).waitFor();
    await entry("Ordinary group fixture").waitFor();await entry("Ordinary DM fixture").waitFor();
    await clear.waitFor();
    assert.match(await description(),/5 unread messages/);
    await toggle();await popup.getByText("No saved mentions",{exact:true}).waitFor();
    // Closing never changes the ledger nor persists a view filter. Assert
    // real DOM hiding separately from the ARIA locator's hidden filtering.
    const rawPopup=page.locator('[role="dialog"][aria-label="Notifications"]');
    await filter.focus();await key("Escape");await popup.waitFor({state:"hidden"});
    await rawPopup.waitFor({state:"hidden"});
    assert.equal(await rawPopup.evaluate(el=>getComputedStyle(el).display),"none");
    assert.equal(await rawPopup.locator('input[type="checkbox"]').isDisabled(),true);
    await focused(trigger);
    await trigger.click();await popup.getByText("2 of 2 saved",{exact:true}).waitFor();
    assert.equal(await filter.isChecked(),false);
    await entry("Ordinary group fixture").waitFor();await entry("Ordinary DM fixture").waitFor();
    assert.deepEqual(await nav(),[]);
    // A scope remount discards the active transient filter and all previous entries.
    await toggle();await popup.getByText("0 of 2 saved",{exact:true}).waitFor();
    await page.evaluate(()=>window.switchScope());
    await popup.waitFor({state:"hidden"});await trigger.click();
    await popup.getByText("0 of 0 saved",{exact:true}).waitFor();
    assert.equal(await filter.isChecked(),false);
    assert.equal(await entry("Ordinary group fixture").count(),0);
    assert.equal(await entry("Ordinary DM fixture").count(),0);
    assert.deepEqual(await nav(),[]);
    assert.deepEqual(await page.evaluate(()=>window.requests),[]);assert.deepEqual(network,[]);assert.deepEqual(errors,[]);
    const committed=await page.evaluate(()=>window.transitions);
    assert.ok(committed.started>0,"synthetic transitions were exercised");
    assert.deepEqual(committed,{started:committed.started,committed:committed.started,pending:0},
      "all injected overview/view/scope state transitions acknowledged a real commit");
    await page.close();
    console.log(`Passed: loaded mention-only filter, unchanged unread count/ledger, prune, close/reset, scope and layout at ${width}px; zero network or navigation.`);
  }
} finally {await browser.close()}
