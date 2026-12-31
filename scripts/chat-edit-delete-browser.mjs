// Optional mounted regression: NODE_PATH=<app and test modules> node scripts/chat-edit-delete-browser.mjs
// Requires esbuild, Playwright and local Chromium; synthetic transport only.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const { chromium } = (() => {
  try { return require("playwright"); } catch { return require("playwright-core"); }
})();
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundle = await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"'},
  stdin:{resolveDir:root,loader:"jsx",contents:`
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import theme from "./src/theme";
    import ChatView,{DEFAULT_PREFS} from "./src/ChatView";
    import {ChatDraftBank} from "./src/chatDraftBank";
    const me={id:1,name:"Sender",email:"sender@example.invalid",role:"user"};
    const peer={id:2,name:"Recipient",email:"recipient@example.invalid",role:"user"};
    const target=location.pathname==="/group"?{kind:"group"}:{kind:"dm",userId:2};
    const drafts=new ChatDraftBank();
    drafts.reconcile({viewer:me.email,orgId:5,account:me.email},t=>t.kind===target.kind&&t.id===(target.kind==="group"?7:2));
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}><ChatView
      draftBank={drafts} me={me} members={[me,peer]} orgId={5} viewerScope={me.email} groupId={7} target={target}
      groupName="Team" prefs={DEFAULT_PREFS} onSeen={()=>{}} onPrefsChange={()=>{}} /></ChakraProvider>);
  `},
  plugins:[{name:"synthetic-encrypted-transport",setup(b) {
    b.onResolve({filter:/^\.\/crypto$/},()=>({path:"crypto",namespace:"fixture"}));
    b.onLoad({filter:/.*/,namespace:"fixture"},()=>({resolveDir:resolve(root,"src"),contents:`
      export * from "./crypto.ts";
      const state=globalThis.fixture={patches:0,deletes:0,reads:0,body:"Message original",removed:false,failRead:false,mode:"malformed"};
      export async function encFetch(path,opts) {
        if((path==="/api/chat/1"||path==="/api/dm/1")&&opts.method==="PATCH"){
          if(!(opts.signal instanceof AbortSignal)||opts.signal.aborted)throw new Error("Missing active conversation lifetime");
          state.patches++; state.failRead=true;
          if(state.mode==="refused") throw Object.assign(new Error("Refused"),{status:403});
          state.body=opts.body.body;
          if(state.mode==="confirmed"){state.failRead=false;return {ok:true}}
          return {};
        }
        if((path.startsWith("/api/chat?")||path.startsWith("/api/dm?"))&&opts.method==="GET"){
          state.reads++;
          if(state.failRead)throw new Error("fixture offline");
          return {messages:state.removed?[]:[{id:1,author:"Sender",email:"sender@example.invalid",body:state.body,created_at:100,reactions:[]}]};
        }
        throw new Error("Unexpected encrypted call");
      }
    `}));
  }}],
});
const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM
  ? {executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
try {
  for(const mode of ["malformed","refused"]){
    const group=mode==="malformed",page=await browser.newPage({viewport:{width:group?390:1280,height:800},hasTouch:group,serviceWorkers:"block"});
    try {
      const url="https://chat.example.invalid/"+(group?"group":"dm"),errors=[],unexpected=[];
      page.on("pageerror",e=>errors.push(e.message));
      await page.routeWebSocket("**/*",socket=>socket.close());
      await page.route("**/*",async route=>{
        const req=route.request(),path=new URL(req.url()).pathname;
        if(req.isNavigationRequest()&&req.url()===url)return route.fulfill({contentType:"text/html",
          body:'<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>'});
        if(req.method()==="GET"&&req.url()==="https://chat.example.invalid/api/presence?org=5")return route.fulfill({json:{presence:[]}});
        if(req.method()==="POST"&&(path==="/api/chat/typing"||path==="/api/dm/typing"))return route.fulfill({json:{ok:true}});
        if(req.method()==="DELETE"&&(path==="/api/chat/1"||path==="/api/dm/1")){
          const phase=await page.evaluate(()=>{const s=globalThis.fixture;s.deletes++;s.failRead=s.mode!=="confirmed";if(s.mode!=="refused")s.removed=true;return s.mode;});
          return route.fulfill(phase==="refused"?{status:403,json:{error:"refused"}}:{json:phase==="confirmed"?{ok:true}:{}});
        }
        unexpected.push(req.url());return route.abort();
      });
      await page.goto(url);await page.addScriptTag({content:bundle.outputFiles[0].text});
      await page.evaluate(mode=>{globalThis.fixture.mode=mode},mode);
      const row=page.locator('[data-chat-row="1"]'),composer=page.locator("textarea"),
        more=row.getByRole("button",{name:"Message actions for message 1",exact:true}),
        menu=page.getByRole("menu"),
        edit=menu.getByRole("menuitem",{name:"Edit message",exact:true}),save=page.getByRole("button",{name:"Save edit",exact:true});
      await row.waitFor();
      // No persistent Reply/Pin/Edit/Delete controls. Keyboard opening and
      // Escape must not send, edit or delete anything.
      assert.equal(await row.getByRole("button",{name:"Edit message",exact:true}).count(),0);
      if(group){
        const touchTarget=await more.boundingBox();
        assert.ok(touchTarget&&touchTarget.width>=44&&touchTarget.height>=44);
      }
      await more.focus();await more.press("Enter");await menu.waitFor();
      await page.waitForFunction(()=>{
        const el=document.activeElement?.closest('[role="menu"]');
        return !!el&&Math.abs(el.getBoundingClientRect().width-el.offsetWidth)<0.5;
      });
      assert.equal(await page.evaluate(()=>matchMedia("(hover: none), (any-pointer: coarse)").matches),group);
      const bounds=await menu.boundingBox(),viewport=page.viewportSize();
      assert.ok(bounds&&viewport&&bounds.width>=(group?264:212)&&bounds.width<=(group?272:220));
      assert.ok(bounds.height<=(group?352:276));
      assert.ok(bounds.x>=-1&&bounds.y>=-1&&bounds.x+bounds.width<=viewport.width+1&&bounds.y+bounds.height<=viewport.height+1);
      const reactionBounds=await menu.getByRole("menuitem",{name:"React with 👍",exact:true}).boundingBox();
      const editBounds=await edit.boundingBox();
      assert.ok(reactionBounds&&editBounds);
      if(group){
        assert.ok(reactionBounds.width>=43.5&&reactionBounds.height>=43.5&&editBounds.height>=43.5);
      }else{
        assert.ok(reactionBounds.width>=32&&reactionBounds.width<=36&&reactionBounds.height>=32&&reactionBounds.height<=36);
        assert.ok(editBounds.height>=32&&editBounds.height<=36);
      }
      await page.keyboard.press("Escape");await menu.waitFor({state:"hidden"});
      await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Message actions for message 1");
      await more.press("ArrowDown");await menu.waitFor();
      // Visible isn't necessarily keyboard-focused: Chakra enters its menu
      // after opening. Test Tab from a genuinely focused menu first.
      await page.waitForFunction(()=>!!document.activeElement?.closest('[role="menu"]'));
      // Failure-only diagnostics for the synthetic mounted fixture. Observers
      // are passive and never focus, close menus or consume keyboard events.
      await more.evaluate(trigger=>{
        const id=trigger.getAttribute("aria-controls");
        const ownMenu=()=>id?document.getElementById(id):null;
        const label=element=>element instanceof Element?{
          tag:element.tagName,role:element.getAttribute("role"),
          ariaLabel:element.getAttribute("aria-label")?.slice(0,120)??null,
          id:element.id||null,
        }:null;
        function style(element){
          if(!element)return null;
          const css=getComputedStyle(element),rect=element.getBoundingClientRect();
          return {...label(element),connected:element.isConnected,
            display:css.display,visibility:css.visibility,opacity:css.opacity,
            ariaHidden:element.getAttribute("aria-hidden"),hidden:element.hasAttribute("hidden"),
            width:Math.round(rect.width*10)/10,height:Math.round(rect.height*10)/10};
        }
        function snapshot(){
          const exact=ownMenu(),ancestors=[];
          for(let el=exact?.parentElement;el&&ancestors.length<4;el=el.parentElement)ancestors.push(style(el));
          return {
            trigger:{...label(trigger),expanded:trigger.getAttribute("aria-expanded"),controls:id},
            active:label(document.activeElement),activeInExactMenu:!!exact?.contains(document.activeElement),
            exactMenu:style(exact),wrappers:ancestors,
            roleMenuCount:document.querySelectorAll('[role="menu"]').length,
            exactLabelCount:document.querySelectorAll('[role="menu"][aria-label="Actions for message 1"]').length,
          };
        }
        const before=snapshot(),events=[],cleanups=[];
        function observe(node,type,capture,stage){
          if(!node)return;
          const listener=event=>{
            if((type==="keydown"||type==="keyup")&&event.key!=="Tab")return;
            if(events.length>=32)return;
            const exact=ownMenu();
            events.push({stage,type:event.type,phase:event.eventPhase,
              key:event.key==="Tab"?"Tab":null,shiftKey:event.key==="Tab"?event.shiftKey:null,
              target:label(event.target),active:label(document.activeElement),
              targetInExactMenu:!!exact?.contains(event.target),
              pathHasExactMenu:!!exact&&event.composedPath().includes(exact),
              expanded:trigger.getAttribute("aria-expanded"),
              defaultPrevented:event.defaultPrevented,cancelBubble:event.cancelBubble});
          };
          node.addEventListener(type,listener,{capture,passive:true});
          cleanups.push(()=>node.removeEventListener(type,listener,{capture}));
        }
        observe(document,"keydown",true,"document capture");
        observe(ownMenu(),"keydown",true,"exact menu capture");
        observe(ownMenu(),"keydown",false,"exact menu bubble");
        observe(document,"keydown",false,"document bubble");
        observe(document,"keyup",true,"document keyup capture");
        observe(document,"focusin",true,"document focusin capture");
        observe(document,"focusout",true,"document focusout capture");
        globalThis.nodarcTabProbe={
          report:()=>({before,after:snapshot(),events:events.slice()}),
          dispose:()=>{cleanups.forEach(remove=>remove());delete globalThis.nodarcTabProbe;},
        };
      });
      try{
        await page.keyboard.press("Tab");await menu.waitFor({state:"hidden"});
      }catch(error){
        try{
          const diagnostic=await page.evaluate(()=>globalThis.nodarcTabProbe?.report());
          console.error("NODARC_TAB_DIAGNOSTIC "+JSON.stringify({mode,group,diagnostic}));
        }catch{
          console.error("NODARC_TAB_DIAGNOSTIC unavailable");
        }
        throw error;
      }finally{
        await page.evaluate(()=>globalThis.nodarcTabProbe?.dispose()).catch(()=>{});
      }
      await page.waitForFunction(()=>!document.activeElement?.closest('[role="menu"]'));
      // Tab can also reach the still-focused trigger during that handoff.
      // Deliberately focus it while expanded and verify native traversal.
      await more.press("ArrowDown");await menu.waitFor();
      await page.waitForFunction(()=>{
        const el=document.activeElement?.closest('[role="menu"]');
        return !!el&&Math.abs(el.getBoundingClientRect().width-el.offsetWidth)<0.5;
      });
      await more.focus();
      assert.equal(await more.evaluate(el=>document.activeElement===el),true);
      await more.press("Tab");await menu.waitFor({state:"hidden"});
      await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")!=="Message actions for message 1"&&
        !document.activeElement?.closest('[role="menu"]'));
      await more.click();await menu.waitFor();await composer.click();await menu.waitFor({state:"hidden"});
      assert.equal(await page.evaluate(()=>globalThis.fixture.patches+globalThis.fixture.deletes),0);
      await composer.fill("Ordinary separate draft");await more.click();await edit.click();await save.waitFor();
      await page.waitForFunction(()=>document.activeElement===document.querySelector("textarea"));
      await composer.fill("Attempted edit");
      await save.click();
      const refresh=page.getByRole("button",{name:"Refresh conversation",exact:true});
      await refresh.waitFor();
      await page.getByText(group?"Saving the edit was not confirmed.":"The edit was refused.",{exact:false}).waitFor();
      assert.equal(await composer.inputValue(),"Attempted edit");
      assert.equal(await save.isDisabled(),true);
      assert.equal(await page.getByRole("button",{name:"Cancel edit",exact:true}).isDisabled(),true);
      assert.equal(await page.evaluate(()=>globalThis.fixture.patches),1);
      await refresh.click();await page.getByText("Could not refresh this conversation.",{exact:false}).waitFor();
      assert.equal(await save.isDisabled(),true);assert.equal(await page.evaluate(()=>globalThis.fixture.patches),1);
      await page.evaluate(()=>{globalThis.fixture.failRead=false});
      await refresh.click();await page.getByText("Check whether your edit is already present",{exact:false}).waitFor();
      assert.equal(await composer.inputValue(),"Attempted edit");
      assert.equal(await save.isDisabled(),false);
      await row.getByText(group?"Attempted edit":"Message original",{exact:true}).waitFor();
      if(group){await page.getByRole("button",{name:"Cancel edit",exact:true}).click();}
      else {
        await page.evaluate(()=>{globalThis.fixture.mode="confirmed"});
        await save.click();await page.getByRole("button",{name:"Send message",exact:true}).waitFor();
        assert.equal(await page.evaluate(()=>globalThis.fixture.patches),2);
      }
      assert.equal(await composer.inputValue(),"Ordinary separate draft");

      await page.evaluate(mode=>{globalThis.fixture.mode=mode},mode);
      async function confirmDelete(){
        await more.click();
        await menu.getByRole("menuitem",{name:"Delete message",exact:true}).click();
        await page.getByRole("alertdialog").getByRole("button",{name:"Delete",exact:true}).click();
      }
      await confirmDelete();
      const review=page.getByRole("button",{name:"Review deletion",exact:true});
      await review.waitFor();
      await page.getByText(group?"Message deletion was not confirmed.":"The delete was refused.",{exact:false}).waitFor();
      assert.equal(await row.count(),1);
      await more.click();
      assert.equal(await menu.getByRole("menuitem",{name:"Delete message",exact:true}).isDisabled(),true);
      await page.keyboard.press("Escape");await menu.waitFor({state:"hidden"});
      assert.equal(await page.evaluate(()=>globalThis.fixture.deletes),1);
      await review.click();await page.getByText("Could not review the message deletion.",{exact:false}).waitFor();
      assert.equal(await row.count(),1);
      assert.equal(await page.evaluate(()=>globalThis.fixture.deletes),1);
      await page.evaluate(()=>{globalThis.fixture.failRead=false});
      await review.click();await page.getByText("Check whether the message is still present",{exact:false}).waitFor();
      if(group){await row.waitFor({state:"detached"});assert.equal(await page.evaluate(()=>globalThis.fixture.deletes),1);}
      else{
        await page.evaluate(()=>{globalThis.fixture.mode="confirmed"});
        await confirmDelete();await row.waitFor({state:"detached"});
        assert.equal(await page.evaluate(()=>globalThis.fixture.deletes),2);
      }
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
    } finally {await page.close();}
  }
  console.log("PASS: group and DM edit/delete receipts, refusal vs uncertainty, preserved separate draft and explicit review.");
} finally {await browser.close();}
