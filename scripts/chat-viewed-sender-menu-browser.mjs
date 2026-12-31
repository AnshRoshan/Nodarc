// The real ChatView, not a hook-only harness: scoped synthetic data and
// intercepted transport, with the ordinary pin and message-action paths.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertAvailableMessageMenuRoom, assertMessageMenuGeometry } from "./message-menu-browser-geometry.mjs";
const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundle = await build({
  absWorkingDir: root, bundle: true, write: false, jsx: "automatic", target: "es2022",
  nodePaths: [dirname(dirname(require.resolve("react/package.json")))],
  define: {"process.env.NODE_ENV": '"production"'},
  stdin: {resolveDir: root, loader: "jsx", contents: `
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import theme from "./src/theme";
    import ChatView,{DEFAULT_PREFS} from "./src/ChatView";
    const me={id:1,name:"Sender",email:"sender@example.invalid",role:"user"};
    const peer={id:2,name:"Recipient",email:"recipient@example.invalid",role:"user"};
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}>
      <div style={{height:"100dvh",display:"flex",flexDirection:"column"}}>
        <ChatView me={me} members={[me,peer]} orgId={5} viewerScope={me.email}
          groupId={7} groupScope="group" target={{kind:"group"}} groupName="Team"
          prefs={DEFAULT_PREFS} onSeen={()=>{}} onPrefsChange={()=>{}} />
      </div>
    </ChakraProvider>);
  `},
  plugins: [{name: "synthetic-viewed-sender-transport", setup(b) {
    b.onResolve({filter: /^\.\/crypto$/}, () => ({path:"crypto", namespace:"fixture"}));
    b.onLoad({filter: /.*/, namespace: "fixture"}, () => ({resolveDir: resolve(root,"src"), contents: `
      export * from "./crypto.ts";
      const state=globalThis.fixture={counts:[],unexpected:[],preferences:0,
        messages:Array.from({length:24},(_,i)=>({
          id:i+1,author:i===11?"Recipient":"Sender",
          email:i===11?"recipient@example.invalid":"sender@example.invalid",
          body:"Synthetic conversation message "+(i+1),created_at:100+i*400,
          ...(i===23?{edited_at:10000}:{}),reactions:[],
        }))};
      export async function encFetch(path,opts) {
        if(path==="/api/chat?group_id=7"&&opts.method==="GET")
          return {messages:state.messages.map(row=>({...row}))};
        if(path==="/api/groups/7/pins"&&opts.method==="GET")
          return {pins:[],can_manage:true,limit:20};
        if(path==="/api/chat/viewed-preference"&&opts.method==="GET") {
          state.preferences++;
          return {enabled:false,available:true};
        }
        if(opts.method==="GET"&&
            (path==="/api/chat/viewed?group_id=7&message_id=1"||
             path==="/api/chat/viewed?group_id=7&message_id=24")&&
            opts.signal instanceof AbortSignal&&!opts.signal.aborted&&!opts.body) {
          const id=Number(new URL(path,"https://chat.example.invalid/").searchParams.get("message_id"));
          state.counts.push(id);
          return {message_id:id,reported_viewers:id===24?3:0};
        }
        state.unexpected.push(opts.method+" "+path);
        throw Error("Unexpected synthetic encrypted request");
      }
    `}));
  }}],
});
if (process.argv.includes("--bundle-only")) {
  console.log("PASS: bundled actual ChatView viewed-count menu fixture");
} else {
  const { chromium } = require("playwright");
  const browser = await chromium.launch({headless: true, ...(process.env.CORTEX_TEST_CHROMIUM
    ? {executablePath: process.env.CORTEX_TEST_CHROMIUM} : {})});
  try {
    for (const width of [320,390,1280]) {
      const touch = width !== 1280;
      const context = await browser.newContext({viewport:{width,height:800},hasTouch:touch,serviceWorkers:"block"});
      try {
        const page = await context.newPage(), origin = "https://chat.example.invalid/", unexpected = [], errors = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.routeWebSocket("**/*", socket => {unexpected.push("websocket");socket.close()});
        await page.route("**/*", route => {
          const req = route.request();
          if (req.isNavigationRequest() && req.method()==="GET" && req.url()===origin)
            return route.fulfill({contentType:"text/html",
              body:'<!doctype html><meta name="viewport" content="width=device-width"><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div>'});
          if (req.method()==="GET" && req.url()===origin+"api/presence?org=5")
            return route.fulfill({json:{presence:[]}});
          if (req.method()==="GET" && req.url()===origin+"api/me")
            return route.fulfill({json:{id:1,name:"Sender",email:"sender@example.invalid",role:"user"}});
          if (req.method()==="GET" && req.url()===origin+"api/groups/7")
            return route.fulfill({json:{group:{id:7,org_id:5,scope:"group",created_by:1},member_ids:[1,2]}});
          unexpected.push(req.method()+" "+req.url());
          return route.abort();
        });
        await page.goto(origin);
        await page.addScriptTag({content:bundle.outputFiles[0].text});
        await page.bringToFront();
        const counts = () => page.evaluate(() => globalThis.fixture.counts);
        const activate = locator => touch ? locator.tap() : locator.click();
        const centerReachable = locator => locator.evaluate(element => {
          const rect = element.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
          return !!hit && (hit===element||element.contains(hit));
        });
        const open = async id => {
          const row = page.locator(`[data-chat-row="${id}"]`);
          const trigger = row.getByRole("button",{name:`Message actions for message ${id}`,exact:true});
          await row.waitFor();
          await trigger.scrollIntoViewIfNeeded();
          await assertAvailableMessageMenuRoom(trigger);
          await activate(trigger);
          const menu = page.getByRole("menu",{name:`Actions for message ${id}`,exact:true});
          await menu.waitFor();
          // Fresh, admitted group management adds the real pin action alongside
          // the count. Do not use a stripped fixture with fewer action rows.
          await menu.getByRole("menuitem",{name:`Pin message ${id}`,exact:true}).waitFor();
          await assertMessageMenuGeometry(page,trigger);
          return {row,trigger,menu};
        };
        await page.waitForFunction(() => globalThis.fixture.preferences>0);
        const incoming = await open(12);
        assert.equal(await incoming.menu.getByRole("menuitem",{name:"View reported views",exact:true}).count(),0);
        assert.deepEqual(await counts(),[],"Incoming messages have no sender aggregate action or implicit read");
        await activate(page.locator("textarea"));
        await incoming.menu.waitFor({state:"hidden"});
        for (const [id,label,expected] of [
          [1,"No reported views among people sharing receipts · snapshot",[1]],
          [24,"Viewed by 3 (among people who share receipts) · may include views before edits · snapshot",[1,24]],
        ]) {
          const {row,trigger,menu} = await open(id);
          const action = menu.getByRole("menuitem",{name:"View reported views",exact:true});
          await action.waitFor();
          const last = menu.getByRole("menuitem",{name:"Delete message",exact:true});
          // Both the added action and the existing last action must remain
          // reachable by ordinary input in a compact, internally scrolling menu.
          await last.scrollIntoViewIfNeeded();
          assert.ok(await centerReachable(last),"Delete remains reachable with the extra count action");
          await assertMessageMenuGeometry(page,trigger);
          await action.scrollIntoViewIfNeeded();
          assert.ok(await centerReachable(action),"The count action is a native hit target");
          await assertMessageMenuGeometry(page,trigger);
          assert.deepEqual(await counts(),expected.slice(0,-1),"Opening a menu does not query count");
          await activate(action);
          await menu.waitFor({state:"hidden"});
          const status = row.getByText(label,{exact:true});
          await status.waitFor();
          assert.equal(await status.getAttribute("role"),"status");
          assert.deepEqual(await counts(),expected,"Exactly one explicit aggregate read for the selected own row");
          assert.equal(await page.locator("[data-chat-row]").getByText(label,{exact:true}).count(),1);
        }
        assert.deepEqual(await page.evaluate(()=>globalThis.fixture.unexpected),[],"Opted-out viewer does not report or perform another encrypted action");
        assert.deepEqual(unexpected,[]);
        assert.deepEqual(errors,[]);
      } finally {
        await context.close();
      }
    }
    console.log("PASS: actual group ChatView sender-only count, native menu reachability, exact row snapshots and opted-out quiet transport at 320/390/1280");
  } finally {
    await browser.close();
  }
}
