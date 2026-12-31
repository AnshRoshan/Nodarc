// Optional mounted regression: NODE_PATH=<app and test modules> node scripts/chat-image-preview-browser.mjs
// Uses synthetic endpoints and the already-decoded same-origin image only.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url);
const {build}=require("esbuild");
const {chromium}=(()=>{try{return require("playwright")}catch{return require("playwright-core")}})();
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
    import ChatView,{DEFAULT_PREFS} from "./src/ChatView";
    const me={id:1,name:"Sender",email:"sender@example.invalid",role:"user"};
    const peer={id:2,name:"Recipient",email:"recipient@example.invalid",role:"user"};
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}>
      <div style={{height:"100dvh",display:"flex",flexDirection:"column"}}>
        <ChatView me={me} members={[me,peer]} orgId={5} viewerScope={me.email} groupId={7} target={{kind:"group"}}
          groupName="Team" prefs={DEFAULT_PREFS} onSeen={id=>globalThis.fixture.seen.push(id)} onPrefsChange={()=>{}} />
      </div>
    </ChakraProvider>);
  `},
  plugins:[{name:"synthetic-image-preview-transport",setup(b){
    b.onResolve({filter:/^\.\/crypto$/},()=>({path:"crypto",namespace:"fixture"}));
    b.onLoad({filter:/.*/,namespace:"fixture"},()=>({resolveDir:resolve(root,"src"),contents:`
      export * from "./crypto.ts";
      const message=(id,body)=>({id,author:"Recipient",email:"recipient@example.invalid",body,created_at:100+id,reactions:[]});
      const state=globalThis.fixture={denied:false,seen:[],posts:0,messages:[
        ...Array.from({length:18},(_,i)=>message(i+1,"Sample chat line "+(i+1))),
        message(19,"![Sample photo](/api/chat-image/42)"),message(20,"After image")
      ],append:()=>state.messages.push(message(21,"Newest message"))};
      export async function encFetch(path,opts){
        if(path.startsWith("/api/chat?")&&opts.method==="GET"){
          if(state.denied)throw Object.assign(Error("Fixture access removed"),{status:403});
          return {messages:state.messages.map(m=>({...m}))};
        }
        if(opts.method==="POST"){state.posts++;return {ok:true}}
        throw new Error("Unexpected encrypted request");
      }
    `}));
  }}],
});
const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM
  ? {executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
try{
  for(const width of [390,1280]){
    const context=await browser.newContext({viewport:{width,height:800},hasTouch:width===390,serviceWorkers:"block"});
    try{
      const page=await context.newPage(),url="https://chat.example.invalid/",unexpected=[],errors=[],reads=[];
      page.on("pageerror",e=>errors.push(e.message));await page.routeWebSocket("**/*",s=>s.close());
      const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL/oAAAAASUVORK5CYII=","base64");
      await page.route("**/*",route=>{
        const req=route.request(),path=new URL(req.url()).pathname;
        if(req.isNavigationRequest()&&req.url()===url)return route.fulfill({contentType:"text/html",
          body:'<!doctype html><meta name="viewport" content="width=device-width"><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div>'});
        if(req.method()==="GET"&&req.url()==="https://chat.example.invalid/api/presence?org=5")return route.fulfill({json:{presence:[]}});
        if(req.method()==="POST"&&path==="/api/chat/typing")return route.fulfill({json:{ok:true}});
        if(req.method()==="GET"&&path==="/api/chat-image/42"){
          reads.push(req.url());
          return route.fulfill({body:png,contentType:"image/png",headers:{"Cache-Control":"no-store"}});
        }
        unexpected.push(req.url());return route.abort();
      });
      await page.goto(url);await page.addScriptTag({content:bundle.outputFiles[0].text});
      const row=page.locator('[data-chat-row="19"]'),preview=row.getByRole("button",{name:"Preview image Sample photo",exact:true});
      const composer=page.locator("textarea"),dialog=page.getByRole("dialog");
      await row.waitFor();await composer.fill("Unsent ordinary draft");
      await row.scrollIntoViewIfNeeded();
      await row.getByRole("img",{name:"Sample photo",exact:true}).waitFor();
      await preview.scrollIntoViewIfNeeded();
      await page.waitForFunction(()=>{
        const button=document.querySelector('[aria-label="Preview image Sample photo"]');
        return !!button&&!button.disabled&&button.parentElement?.querySelector("img")?.naturalWidth>0;
      });
      await preview.evaluate(button=>{
        const fixture=globalThis.fixture;
        fixture.source=button.parentElement?.querySelector("img");
        let scroller=button.parentElement;
        while(scroller&&getComputedStyle(scroller).overflowY!=="auto")scroller=scroller.parentElement;
        if(!scroller)throw Error("Timeline scroller missing");
        fixture.scroller=scroller;fixture.scrollTop=scroller.scrollTop;
      });
      const baselineReads=reads.length;
      assert.ok(baselineReads>0);
      const checkPreview=async()=>{
        await dialog.waitFor();
        const canvas=dialog.getByRole("img",{name:"Still preview of Sample photo",exact:true});
        await canvas.waitFor();
        await page.waitForFunction(()=>document.querySelector('canvas[aria-label="Still preview of Sample photo"]')?.width>0);
        assert.equal(await canvas.evaluate(el=>el.width),1);
        assert.equal(await canvas.evaluate(el=>el.height),1);
        await canvas.evaluate(el=>{globalThis.fixture.canvas=el;});
        assert.equal(await row.locator('button[aria-label="Preview image Sample photo"]').evaluate(button=>
          button.parentElement?.querySelector("img")===globalThis.fixture.source),true);
        await dialog.getByText("Image preview · still frame",{exact:true}).waitFor();
        const back=dialog.getByRole("button",{name:"Back to chat",exact:true});
        const target=await back.boundingBox();
        assert.ok(target&&target.height>=44);
        if(width===390){
          const box=await dialog.boundingBox();
          const geometry=await dialog.evaluate(el=>{
            const info=node=>{
              const r=node.getBoundingClientRect(),css=getComputedStyle(node);
              return {x:r.x,y:r.y,width:r.width,height:r.height,
                marginLeft:css.marginLeft,marginRight:css.marginRight,marginTop:css.marginTop,marginBottom:css.marginBottom,
                cssWidth:css.width,cssHeight:css.height,minHeight:css.minHeight,maxHeight:css.maxHeight,maxWidth:css.maxWidth,
                transform:css.transform,display:css.display};
            };
            return {dialog:info(el),container:el.parentElement?info(el.parentElement):null,
              viewport:{width:innerWidth,height:innerHeight,visualWidth:visualViewport?.width,visualHeight:visualViewport?.height}};
          });
          assert.ok(box&&box.width>=388&&box.height>=798,"Mobile image preview must fill the viewport: "+JSON.stringify(geometry));
          assert.ok(box.x>=-1&&box.x<=1&&box.y>=-1&&box.y<=1&&box.x+box.width<=391&&box.y+box.height<=801,
            "Mobile image preview must meet the viewport edges: "+JSON.stringify(geometry));
        }
        assert.equal(reads.length,baselineReads);
        assert.equal(context.pages().length,1);
        return back;
      };
      const checkClose=async()=>{
        await dialog.waitFor({state:"hidden"});
        await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Preview image Sample photo");
        await page.waitForFunction(()=>!!globalThis.fixture.canvas&&!globalThis.fixture.canvas.isConnected&&
          globalThis.fixture.canvas.width===0&&globalThis.fixture.canvas.height===0);
        assert.equal(await composer.inputValue(),"Unsent ordinary draft");
        assert.equal(await preview.evaluate(button=>button.parentElement?.querySelector("img")===globalThis.fixture.source),true);
        assert.ok(await page.evaluate(()=>Math.abs(globalThis.fixture.scroller.scrollTop-globalThis.fixture.scrollTop)<=2));
        assert.equal(page.url(),url);assert.equal(reads.length,baselineReads);
        assert.equal(context.pages().length,1);
      };
      await preview.click();
      const back=await checkPreview();
      await page.evaluate(()=>globalThis.fixture.append());
      await page.locator('[data-chat-row="21"]').waitFor({state:"attached"});
      // The canvas actually mounts inside Chakra's deferred portal, and a
      // parent chat rerender must neither replace nor reset the drawn buffer.
      const still=dialog.getByRole("img",{name:"Still preview of Sample photo",exact:true});
      await still.waitFor();
      assert.equal(await still.evaluate(el=>el===globalThis.fixture.canvas&&el.width===1&&el.height===1),true);
      assert.equal(await page.evaluate(()=>globalThis.fixture.seen.includes(21)),false);
      await back.click();await checkClose();

      await preview.press("Enter");await checkPreview();
      await page.keyboard.press("Escape");await checkClose();

      // The preview must not survive deletion of the source or access loss.
      await preview.click();await checkPreview();
      if(width===390){
        await page.evaluate(()=>{globalThis.fixture.messages=globalThis.fixture.messages.filter(m=>m.id!==19)});
        await row.waitFor({state:"detached"});
      }else{
        await page.evaluate(()=>{globalThis.fixture.denied=true;});
      }
      await dialog.waitFor({state:"hidden"});
      await page.waitForFunction(()=>!!globalThis.fixture.canvas&&!globalThis.fixture.canvas.isConnected&&
        globalThis.fixture.canvas.width===0&&globalThis.fixture.canvas.height===0);
      assert.equal(await preview.count(),0);
      assert.equal(await page.evaluate(()=>globalThis.fixture.posts),0);
      assert.equal(reads.length,baselineReads);
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
    } finally {await context.close();}
  }
  console.log("PASS: canonical still-frame image preview, Back/Escape, preserved chat draft and viewport, no extra image reads, cleared on deletion or access loss.");
}finally{await browser.close();}
