// Optional mounted regression: NODE_PATH=<app and test modules> node scripts/chat-attachment-links-browser.mjs
// Requires esbuild, Playwright and local Chromium; synthetic endpoints only.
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
    import ChatView,{DEFAULT_PREFS} from "./src/ChatView";
    const me={id:1,name:"Sender",email:"sender@example.invalid",role:"user"};
    const peer={id:2,name:"Recipient",email:"recipient@example.invalid",role:"user"};
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}><ChatView
      me={me} members={[me,peer]} orgId={5} viewerScope={me.email} groupId={7} target={{kind:"group"}}
      groupName="Team" prefs={DEFAULT_PREFS} onSeen={()=>{}} onPrefsChange={()=>{}}/></ChakraProvider>);
  `},
  plugins:[{name:"synthetic-attachment-transport",setup(b){
    b.onResolve({filter:/^\.\/crypto$/},()=>({path:"crypto",namespace:"fixture"}));
    b.onLoad({filter:/.*/,namespace:"fixture"},()=>({resolveDir:resolve(root,"src"),contents:`
      export * from "./crypto.ts";
      const state=globalThis.fixture={posts:[],messages:[
        "[External guide](https://docs.example.invalid/guide)",
        "[Internal guide](/docs/guide)",
        "[Ordinary similar path](/api/chat-image-other)",
        "[Report](/api/chat-image/4)",
      ].map((body,i)=>({id:i+1,author:"Recipient",email:"recipient@example.invalid",body,created_at:100+i,reactions:[]}))};
      export async function encFetch(path,opts){
        if(path.startsWith("/api/chat?")&&opts.method==="GET")return {messages:state.messages.map(m=>({...m}))};
        if(path.startsWith("/api/chat?")&&opts.method==="POST"){
          state.posts.push(opts.body.body);
          state.messages.push({id:state.messages.length+1,author:"Sender",email:"sender@example.invalid",body:opts.body.body,created_at:110+state.posts.length,reactions:[]});
          return {ok:true};
        }
        throw new Error("Unexpected encrypted request");
      }
    `}));
  }}],
});
if(process.argv.includes("--bundle-only")){
  console.log("PASS: bundled actual loaded-attachment name-filter fixture");
}else{
const {chromium}=(()=>{try{return require("playwright")}catch{return require("playwright-core")}})();
const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM
  ? {executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
try{
  for(const width of [390,1280]){
    const context=await browser.newContext({viewport:{width,height:800},serviceWorkers:"block",acceptDownloads:true});
    try{
      const page=await context.newPage(),url="https://chat.example.invalid/",unexpected=[],errors=[],uploads=[],reads=[];
      page.on("pageerror",e=>errors.push(e.message));await page.routeWebSocket("**/*",s=>s.close());
      await context.route("https://docs.example.invalid/guide",r=>r.fulfill({contentType:"text/html",body:"Synthetic external guide"}));
      await context.route("https://chat.example.invalid/docs/guide",r=>r.fulfill({contentType:"text/html",body:"Synthetic internal guide"}));
      const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL/oAAAAASUVORK5CYII=","base64");
      await page.route("**/*",route=>{
        const req=route.request(),path=new URL(req.url()).pathname;
        if(req.isNavigationRequest()&&req.url()===url)return route.fulfill({contentType:"text/html",
          body:'<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>'});
        if(req.method()==="GET"&&req.url()==="https://chat.example.invalid/api/presence?org=5")return route.fulfill({json:{presence:[]}});
        if(req.method()==="POST"&&path==="/api/chat/typing")return route.fulfill({json:{ok:true}});
        if(req.method()==="POST"&&path==="/api/chat-image"){
          const id=11+uploads.length;uploads.push(req.url());return route.fulfill({json:{id,url:"/api/chat-image/"+id}});
        }
        if(req.method()==="GET"&&["/api/chat-image/4","/api/chat-image/11","/api/chat-image/13","/api/chat-image/12"].includes(path)){
          reads.push(path);
          return route.fulfill(path==="/api/chat-image/13"?{body:png,contentType:"image/png"}:{body:"fixture",contentType:"application/octet-stream"});
        }
        if(path==="/docs/guide"||req.url()==="https://docs.example.invalid/guide")return route.fallback();
        unexpected.push(req.url());return route.abort();
      });
      await page.goto(url);await page.addScriptTag({content:bundle.outputFiles[0].text});
      const row=id=>page.locator(`[data-chat-row="${id}"]`);
      const send=page.getByRole("button",{name:"Send message",exact:true}),composer=page.locator("textarea");
      await row(4).waitFor();
      for(const [id,name,href] of [[1,"External guide","https://docs.example.invalid/guide"],[2,"Internal guide","/docs/guide"],[3,"Ordinary similar path","/api/chat-image-other"]]){
        const link=row(id).getByRole("link",{name,exact:true});
        assert.equal(await link.getAttribute("href"),href);
        assert.equal(await link.getAttribute("target"),"_blank");
        assert.equal(await row(id).getByText("Tap to download").count(),0);
      }
      assert.equal(await row(4).getByText("Tap to download").count(),1);
      assert.deepEqual(reads,[]);
      // A valid scope can have attachments but no images. An empty category
      // should not be reported as an empty conversation or infer unloaded files.
      await page.getByRole("button",{name:"Search this conversation"}).click();
      const beforeUploadDialog=page.getByRole("dialog");
      await beforeUploadDialog.getByRole("button",{name:"Files in loaded messages"}).click();
      const emptyImageFilter=beforeUploadDialog.getByRole("combobox",{name:"Attachment type"});
      await emptyImageFilter.selectOption("images");
      await beforeUploadDialog.getByText("No images in the loaded messages.",{exact:true}).waitFor();
      assert.equal(await beforeUploadDialog.getByRole("list",{name:"Conversation attachments"}).count(),0);
      assert.deepEqual(await emptyImageFilter.locator("option").allTextContents(),
        ["All (1)","Images (0)","Files and audio (1)"]);
      await beforeUploadDialog.getByRole("button",{name:"Close",exact:true}).click();
      await beforeUploadDialog.waitFor({state:"hidden"});
      assert.deepEqual(reads,[]);
      const [popup]=await Promise.all([page.waitForEvent("popup"),row(1).getByRole("link",{name:"External guide"}).click()]);
      await popup.getByText("Synthetic external guide").waitFor();await popup.close();
      const [internal]=await Promise.all([page.waitForEvent("popup"),row(2).getByRole("link",{name:"Internal guide"}).click()]);
      await internal.getByText("Synthetic internal guide").waitFor();await internal.close();
      await page.bringToFront();

      const fileName="résumé [Q1] (final) & draft.txt";
      const input=page.locator('input[type="file"]');
      await input.setInputFiles({name:fileName,mimeType:"text/plain",buffer:Buffer.from("fixture")});
      await page.getByRole("button",{name:"Remove "+fileName}).waitFor();
      await send.click();await row(5).waitFor();
      assert.deepEqual(await page.evaluate(()=>globalThis.fixture.posts),
        ["[résumé \\[Q1\\] (final) \\& draft.txt](/api/chat-image/11)"]);
      await row(5).getByText(fileName,{exact:true}).waitFor();
      await row(5).getByText("Tap to download",{exact:true}).waitFor();
      const [download]=await Promise.all([page.waitForEvent("download"),row(5).getByText("Tap to download").click()]);
      assert.equal(download.suggestedFilename(),fileName);await download.delete();

      const mixed="notes [appendix] *β* &copy;.txt";
      await composer.fill("Shared file");
      await input.setInputFiles({name:mixed,mimeType:"text/plain",buffer:Buffer.from("fixture")});
      await page.getByRole("button",{name:"Remove "+mixed}).waitFor();
      await send.click();await row(6).waitFor();
      await row(6).getByText(mixed,{exact:true}).waitFor();
      assert.equal(await row(6).getByText("Tap to download").count(),0);
      assert.ok((await row(6).textContent()).includes("Shared file"));

      const imageName="photo [β] (1).png";
      await input.setInputFiles({name:imageName,mimeType:"image/png",buffer:png});
      await page.getByRole("button",{name:"Remove "+imageName}).waitFor();
      await page.waitForFunction(()=>Array.from(document.querySelectorAll("[style]")).some(el=>el.style.backgroundImage.includes("/api/chat-image/13")));
      await send.click();await row(7).waitFor();
      await row(7).getByRole("img",{name:imageName,exact:true}).waitFor();
      // The search disclosure indexes only this rendered conversation. Opening
      // it must not fetch attachments, visit links, or navigate away from chat.
      await page.getByRole("button",{name:"Search this conversation"}).click();
      const dialog=page.getByRole("dialog");
      const beforeReads=reads.length;
      await dialog.getByRole("button",{name:"Files in loaded messages"}).click();
      const items=dialog.getByRole("list",{name:"Conversation attachments"});
      assert.equal(await items.getByRole("button").count(),4);
      for(const [id,name] of [[4,"Report"],[5,fileName],[6,mixed],[7,imageName]]){
        await items.getByRole("button",{name:`Show ${name} in message ${id}`,exact:true}).waitFor();
      }
      assert.equal(await items.getByText(/guide|Ordinary similar path/i).count(),0);
      const filter=dialog.getByRole("combobox",{name:"Attachment type"});
      assert.equal(await filter.inputValue(),"all");
      assert.deepEqual(await filter.locator("option").allTextContents(),["All (4)","Images (1)","Files and audio (3)"]);
      const byName=dialog.getByRole("textbox",{name:"Filter loaded attachments by name",exact:true});
      const clearName=dialog.getByRole("button",{name:"Clear attachment name filter",exact:true});
      await byName.fill("RE\u0301SUME\u0301 [q1]");
      await dialog.getByText("Showing 1 of 1 matching attachments in loaded messages.",{exact:true}).waitFor();
      assert.equal(await items.getByRole("button").count(),1);
      await items.getByRole("button",{name:`Show ${fileName} in message 5`,exact:true}).waitFor();
      assert.deepEqual(await filter.locator("option").allTextContents(),["All (4)","Images (1)","Files and audio (3)"]);
      await filter.selectOption("images");
      await dialog.getByText("No attachment names match in the loaded messages.",{exact:true}).waitFor();
      assert.equal(await items.count(),0,"An incompatible name/category must not reveal other rows");
      const clearBox=await clearName.boundingBox(),fieldBox=await byName.boundingBox(),dialogBox=await dialog.boundingBox();
      assert.ok(clearBox&&fieldBox&&dialogBox&&clearBox.x+clearBox.width<=dialogBox.x+dialogBox.width+1&&fieldBox.width>40,
        "Filter and clear fit the conversation dialog");
      assert.ok(width<500?clearBox.width>=44&&clearBox.height>=44:clearBox.width>=36&&clearBox.height>=36);
      await byName.focus();await byName.press("Tab");
      assert.ok(await clearName.evaluate(el=>document.activeElement===el));
      await clearName.press("Enter");
      assert.equal(await byName.inputValue(),"");
      assert.ok(await byName.evaluate(el=>document.activeElement===el),"Explicit clear restores name filter focus");
      await items.getByRole("button",{name:`Show ${imageName} in message 7`,exact:true}).waitFor();
      await filter.selectOption("all");
      await byName.fill("*β*");
      await items.getByRole("button",{name:`Show ${mixed} in message 6`,exact:true}).waitFor();
      assert.equal(await items.getByRole("button").count(),1,"Punctuation is literal");
      await byName.press("Escape");
      assert.equal(await byName.inputValue(),"");
      assert.ok(await dialog.isVisible(),"Escape clears a nonempty name filter without closing the search dialog");
      await dialog.getByText("Showing 4 of 4 matching attachments in loaded messages.",{exact:true}).waitFor();
      await filter.focus();
      await filter.selectOption("images");
      assert.equal(await filter.evaluate(el=>el===document.activeElement),true);
      await dialog.getByText("Showing 1 of 1 matching attachments in loaded messages.",{exact:true}).waitFor();
      assert.equal(await items.getByRole("button").count(),1);
      await items.getByRole("button",{name:`Show ${imageName} in message 7`,exact:true}).waitFor();
      await filter.selectOption("files");
      await dialog.getByText("Showing 3 of 3 matching attachments in loaded messages.",{exact:true}).waitFor();
      assert.equal(await items.getByRole("button").count(),3);
      assert.equal(await items.getByRole("button",{name:`Show ${imageName} in message 7`,exact:true}).count(),0);
      await byName.fill("Report");
      await dialog.getByText("Showing 1 of 1 matching attachments in loaded messages.",{exact:true}).waitFor();
      await dialog.getByRole("button",{name:"Files in loaded messages"}).click();
      await dialog.getByRole("button",{name:"Files in loaded messages"}).click();
      assert.equal(await filter.inputValue(),"all");
      assert.equal(await byName.inputValue(),"","Collapsing the disclosure discards the local name filter");
      await dialog.getByText("Showing 4 of 4 matching attachments in loaded messages.",{exact:true}).waitFor();
      await filter.selectOption("files");
      assert.equal(reads.length,beforeReads);
      await items.getByRole("button",{name:`Show ${mixed} in message 6`,exact:true}).click();
      await dialog.waitFor({state:"hidden"});
      await page.waitForFunction(()=>document.activeElement?.getAttribute("data-chat-row")==="6");
      assert.equal(page.url(),url);
      assert.equal(uploads.length,3);
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
    } finally {await context.close();}
  }
  console.log("PASS: ordinary links open native tabs; escaped attachment filenames retain file/image cards, displayed text and download name; loaded attachment type/name filters, keyboard focus and source navigation.");
} finally{await browser.close();}
}
