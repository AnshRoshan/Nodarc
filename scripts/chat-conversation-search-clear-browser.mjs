// Actual ChatChannels mounted against synthetic props; no live requests.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url);
const {build}=require("esbuild");
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const bundle=await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"'},
  stdin:{resolveDir:root,loader:"jsx",contents:`
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import theme from "./src/theme";
    import ChatChannels from "./src/ChatChannels";
    import {DEFAULT_PREFS} from "./src/ChatView";
    const fixture=globalThis.fixture={selections:[],preferences:[],escapes:0};
    window.addEventListener("keydown",e=>{if(e.key==="Escape")fixture.escapes++});
    const me={name:"Ari",email:"ari@example.invalid",role:"user",mfa:false};
    const groups=[{id:10,org_id:1,name:"North",scope:"group",created_by:1},{id:20,org_id:1,name:"South",scope:"group",created_by:1}];
    const groupThreads={
      10:{group_id:10,name:"North",scope:"group",body:"Current room",unread:2,at:10},
      20:{group_id:20,name:"South",scope:"group",body:"Caught up",unread:0,at:20}
    };
    const members=[{...me,id:1},{name:"Peer",email:"peer@example.invalid",role:"user",id:2}];
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}>
      <nav aria-label="Fixture conversations" style={{display:"flex",height:"100vh",width:innerWidth<500?innerWidth-54:234}}>
        <ChatChannels me={me} groups={groups} activeGroupId={10} groupThreads={groupThreads} members={members}
          target={{kind:"group"}} onSelect={x=>fixture.selections.push(x)} onSelectGroup={x=>fixture.selections.push(x)}
          dmUnread={{2:3}} dmPreview={{2:"Unread fixture"}} dmAt={{2:30}} prefs={DEFAULT_PREFS}
          onPrefsChange={x=>fixture.preferences.push(x)} />
      </nav></ChakraProvider>);
  `},
});
if(process.argv.includes("--bundle-only")){
  console.log("PASS: bundled actual ChatChannels clear-search fixture");
}else{
const {chromium}=(()=>{try{return require("playwright")}catch{return require("playwright-core")}})();
const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM
  ?{executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
try {
  for(const width of [320,1280]){
    const mobile=width===320;
    const context=await browser.newContext({viewport:{width,height:800},isMobile:mobile,hasTouch:mobile,serviceWorkers:"block"});
    try {
      const page=await context.newPage(),url="https://chat-list.example.invalid/",unexpected=[],errors=[];
      page.on("pageerror",e=>errors.push(e.message));
      await page.routeWebSocket("**/*",s=>{unexpected.push("WebSocket");s.close()});
      await page.route("**/*",r=>r.request().isNavigationRequest()&&r.request().url()===url
        ?r.fulfill({contentType:"text/html",body:'<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>'})
        :(unexpected.push(r.request().url()),r.abort()));
      await page.goto(url);await page.addScriptTag({content:bundle.outputFiles[0].text});
      const nav=page.getByRole("navigation",{name:"Fixture conversations"});
      const input=nav.getByRole("textbox",{name:"Search conversations or people",exact:true});
      const clear=nav.getByRole("button",{name:"Clear conversation search",exact:true});
      const unread=nav.getByRole("button",{name:"Unread",exact:true});
      const north=nav.getByRole("button",{name:/North.*Current room/});
      const peer=nav.getByRole("button",{name:/Peer.*Unread fixture/});
      const focused=locator=>locator.evaluate(n=>document.activeElement===n);
      const rowBox=()=>input.evaluate(n=>n.parentElement.getBoundingClientRect().height);
      const checkCleared=async()=>{
        assert.equal(await input.inputValue(),"");
        assert.equal(await clear.count(),0);
        assert.ok(await focused(input),"Clear returns keyboard focus to search");
        assert.equal(await unread.getAttribute("aria-pressed"),"true");
        await north.waitFor();await peer.waitFor();
        assert.equal(await north.getAttribute("aria-current"),"true","Current conversation remains selected");
      };
      await unread.click();await north.waitFor();await peer.waitFor();
      const initialHeight=await rowBox();
      await input.fill("unmatched fixture");
      await nav.getByText("No unread chats match your search.",{exact:true}).waitFor();
      await clear.waitFor();
      assert.equal(await rowBox(),initialHeight,"Clear does not push the conversation list down");
      const button=await clear.boundingBox(), container=await nav.boundingBox(), field=await input.boundingBox();
      assert.ok(button.x>=container.x&&button.x+button.width<=container.x+container.width+1&&field.width>40,
        "Clear target fits narrow conversations sidebar without crushing the input");
      assert.ok(mobile?button.width>=44&&button.height>=44:button.width<=32&&button.height<=32);
      // A true Tab stop and both native button keyboard activation keys.
      await input.press("Tab");assert.ok(await focused(clear));
      await clear.press("Enter");await checkCleared();
      await input.fill("unmatched fixture");
      await input.press("Tab");assert.ok(await focused(clear));
      await clear.press("Space");await checkCleared();
      // Escape clears a nonempty input but does not interfere with composition or empty input.
      await input.fill("unmatched fixture");
      await input.dispatchEvent("keydown",{key:"Escape",bubbles:true,isComposing:true});
      assert.equal(await input.inputValue(),"unmatched fixture");
      const escapes=await page.evaluate(()=>fixture.escapes);
      await input.press("Escape");await checkCleared();
      assert.equal(await page.evaluate(()=>fixture.escapes),escapes,"Nonempty Escape handled locally");
      await input.press("Escape");
      assert.equal(await page.evaluate(()=>fixture.escapes),escapes+1,"Empty Escape follows ordinary navigation");
      await input.fill("Peer");await peer.waitFor();assert.equal(await north.count(),0);
      if(mobile)await clear.tap();else await clear.click();
      await checkCleared();
      assert.deepEqual(await page.evaluate(()=>fixture.selections),[],"Clear never retargets or opens a conversation");
      assert.deepEqual(await page.evaluate(()=>fixture.preferences),[]);
      assert.deepEqual(unexpected,[],"No network requests or external reads");
      assert.deepEqual(errors,[]);
      console.log("PASS: accessible conversation search clear, keyboard, focus, filter and geometry",width);
    }finally{await context.close();}
  }
}finally{await browser.close();}
}
