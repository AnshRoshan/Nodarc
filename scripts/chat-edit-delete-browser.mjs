// Optional mounted regression: NODE_PATH=<app and test modules> node scripts/chat-edit-delete-browser.mjs
// Requires esbuild, Playwright and local Chromium; synthetic transport only.
import assert from "node:assert/strict";
import { assertAvailableMessageMenuRoom, assertMessageMenuGeometry } from "./message-menu-browser-geometry.mjs";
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
  for(const [mode,width] of [["malformed",320],["malformed",390],["refused",1280]]){
    const group=mode==="malformed",page=await browser.newPage({viewport:{width,height:800},hasTouch:group,serviceWorkers:"block"});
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
      // Check the actual controlled DOM node, not only getByRole: aria-hidden
      // or opacity:0 alone must not make an invisible menu seem dismissed.
      async function assertClosedDOM(){
        const id=await more.getAttribute("aria-controls");
        assert.ok(id);
        await page.waitForFunction(menuId=>{
          const trigger=document.querySelector('[data-chat-row="1"] button[aria-label="Message actions for message 1"]');
          const exact=document.getElementById(menuId);
          return trigger?.getAttribute("aria-expanded")==="false"&&!!exact&&
            exact.getAttribute("aria-hidden")==="true"&&getComputedStyle(exact).display==="none"&&
            exact.getClientRects().length===0&&!exact.contains(document.activeElement)&&
            Array.from(exact.querySelectorAll("button,[tabindex]")).every(el=>el.getClientRects().length===0);
        },id);
      }
      await row.waitFor();
      // No persistent Reply/Pin/Edit/Delete controls. Keyboard opening and
      // Escape must not send, edit or delete anything.
      assert.equal(await row.getByRole("button",{name:"Edit message",exact:true}).count(),0);
      if(group){
        const touchTarget=await more.boundingBox();
        assert.ok(touchTarget&&touchTarget.width>=44&&touchTarget.height>=44);
      }
      await assertAvailableMessageMenuRoom(more);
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
      await assertMessageMenuGeometry(page,more);
      const reactionBounds=await menu.getByRole("menuitem",{name:"React with 👍",exact:true}).boundingBox();
      const editBounds=await edit.boundingBox();
      assert.ok(reactionBounds&&editBounds);
      if(group){
        assert.ok(reactionBounds.width>=43.5&&reactionBounds.height>=43.5&&editBounds.height>=43.5);
      }else{
        assert.ok(reactionBounds.width>=32&&reactionBounds.width<=36&&reactionBounds.height>=32&&reactionBounds.height<=36);
        assert.ok(editBounds.height>=32&&editBounds.height<=36);
      }
      await page.keyboard.press("Escape");await menu.waitFor({state:"hidden"});await assertClosedDOM();
      await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Message actions for message 1");
      // The ordinary closed-trigger Tab destination is the exact reference
      // for native traversal after either real menu-opening handoff path.
      const focusFacts=()=>more.evaluate(trigger=>{
        const active=document.activeElement, exact=document.getElementById(trigger.getAttribute("aria-controls"));
        return {expanded:trigger.getAttribute("aria-expanded"), tag:active?.tagName,
          role:active?.getAttribute("role"), label:active?.getAttribute("aria-label"),
          onTrigger:active===trigger, inOwnMenu:!!exact?.contains(active),
          display:exact?getComputedStyle(exact).display:null};
      });
      const afterClosedTriggerTab=async()=>{
        await page.keyboard.press("Tab");
        await page.waitForFunction(()=>document.activeElement===globalThis.fixture.closedTriggerTabTarget)
          .catch(async error=>{throw new Error("Native Tab did not reach the ordinary closed-trigger destination: "+JSON.stringify(await focusFacts()),{cause:error});});
      };
      await page.keyboard.press("Tab");
      const outside=await more.evaluate(trigger=>{
        const active=document.activeElement, exact=document.getElementById(trigger.getAttribute("aria-controls"));
        globalThis.fixture.closedTriggerTabTarget=active;
        return !!active&&active.isConnected&&active!==document.body&&active!==trigger&&
          !exact?.contains(active)&&active.tabIndex>=0;
      });
      assert.equal(outside,true,"Escape then ordinary Tab must leave the closed trigger: "+JSON.stringify(await focusFacts()));
      const captureTab=()=>more.evaluate(trigger=>{
        globalThis.fixture.menuTabTrace=null;
        document.addEventListener("keydown",function capture(event){
          if(event.key!=="Tab")return;
          document.removeEventListener("keydown",capture,true);
          const exact=document.getElementById(trigger.getAttribute("aria-controls"));
          globalThis.fixture.menuTabTrace={
            trusted:event.isTrusted,shift:event.shiftKey,expanded:trigger.getAttribute("aria-expanded"),
            target:event.target===trigger?"trigger":exact?.contains(event.target)?"own-menu":"outside",
            role:event.target instanceof Element?event.target.getAttribute("role"):null,
            focused:event.target===document.activeElement,
          };
        },true);
      });
      const readTab=()=>page.evaluate(()=>globalThis.fixture.menuTabTrace);
      const checkTrace=async(shift,expected)=>{
        const trace=await readTab();
        assert.ok(trace&&trace.trusted&&trace.focused&&trace.expanded==="true"&&trace.shift===shift&&
          expected.includes(trace.target),"Actual expanded-menu Tab target: "+JSON.stringify({trace,focus:await focusFacts()}));
        return trace;
      };
      for(const shift of [false,true]){
        await more.focus();await page.keyboard.press("ArrowDown");await menu.waitFor();
        // Deterministic, genuinely focused item: both Tab directions must
        // dismiss, restore the trigger and permit ordinary traversal.
        await page.waitForFunction(id=>{
          const el=document.getElementById(id),item=document.activeElement;
          return !!el&&el.contains(item)&&item.getAttribute("role")==="menuitem";
        },await more.getAttribute("aria-controls"));
        await captureTab();await page.keyboard.press(shift?"Shift+Tab":"Tab");
        const trace=await checkTrace(shift,["own-menu"]);
        assert.equal(trace.role,"menuitem");
        await menu.waitFor({state:"hidden"});await assertClosedDOM();
        await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Message actions for message 1")
          .catch(async error=>{throw new Error("Menu item Tab did not restore trigger: "+JSON.stringify(await focusFacts()),{cause:error});});
        await afterClosedTriggerTab();
      }
      // Reach the real asynchronous opening handoff with trusted input. Do
      // not force focus out of an already-open, library-owned menu. The
      // scheduler decides whether this immediate Tab lands on the expanded
      // trigger or its own menu; verify the actual target and exact outcome.
      await more.focus();await captureTab();
      await page.keyboard.press("ArrowDown");await page.keyboard.press("Tab");
      const handoff=await checkTrace(false,["trigger","own-menu"]);
      await menu.waitFor({state:"hidden"});await assertClosedDOM();
      if(handoff.target==="own-menu"){
        await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Message actions for message 1")
          .catch(async error=>{throw new Error("Opening menu Tab did not restore trigger: "+JSON.stringify({handoff,focus:await focusFacts()}),{cause:error});});
        await afterClosedTriggerTab();
      }else{
        await page.waitForFunction(()=>document.activeElement===globalThis.fixture.closedTriggerTabTarget)
          .catch(async error=>{throw new Error("Expanded trigger Tab failed native traversal: "+JSON.stringify({handoff,focus:await focusFacts()}),{cause:error});});
      }
      console.log("PASS: real opening Tab handoff",width,JSON.stringify(handoff));
      // Preserve normal pointer/touch same-trigger toggling independently
      // of keyboard dismissal. No forced focus or click after auto-close.
      const toggle=()=>group?more.tap():more.click();
      await toggle();await menu.waitFor();await assertMessageMenuGeometry(page,more);
      await toggle();await menu.waitFor({state:"hidden"});await assertClosedDOM();
      await more.click();await menu.waitFor();await assertMessageMenuGeometry(page,more);
      await composer.click();await menu.waitFor({state:"hidden"});await assertClosedDOM();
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
      await page.keyboard.press("Escape");await menu.waitFor({state:"hidden"});await assertClosedDOM();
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
