// Mounted notification inbox keyboard/focus regression with synthetic
// admitted overview snapshots. No server, account, notification permission,
// or real messages are used. Requires esbuild, app deps, Playwright, Chromium.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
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
    import NotificationCenter from "./src/NotificationCenter";
    import theme from "./src/theme";
    const me={id:1,email:"fixture-own",name:"Fixture Own",role:"user"};
    const peer={id:2,email:"fixture-peer",name:"Fixture Peer",role:"user"};
    const members=[me,peer], snapshot=(group,id,n,body)=>({
      gs:null,dms:[],gss:[{group_id:group,last_id:id,unread:n,body,last_sender:2,at:1700000000}]
    });
    window.navigations=[];window.requests=[];
    window.fetch=async(url,init)=>{window.requests.push([String(url),init?.method]);throw Error("Unexpected request")};
    function App(){
      const [data,setData]=useState(snapshot(10,101,12,"First fixture"));
      const [viewing,setViewing]=useState(null);
      window.revoke=()=>setData({gs:null,dms:[],gss:[]});
      window.unavailable=()=>setData(null);
      window.refresh=()=>setData(old=>old?{...old}:old);
      window.next=(group,id,n,body)=>setData(snapshot(group,id,n,body));
      window.view=key=>setViewing(key);
      return <ChakraProvider theme={theme}><div style={{display:"flex",justifyContent:"flex-end"}}>
        <NotificationCenter me={me} members={members} overview={data} viewingKey={viewing}
          onNavigate={target=>window.navigations.push(target)}/>
        <button>Elsewhere</button>
      </div></ChakraProvider>;
    }
    createRoot(document.getElementById("root")).render(<App/>);`}
});
const browser=await chromium.launch({headless:true,
  ...(process.env.NODARC_TEST_CHROMIUM?{executablePath:process.env.NODARC_TEST_CHROMIUM}:{})});
try {
  const page=await browser.newPage({viewport:{width:390,height:600},serviceWorkers:"block"});
  page.setDefaultTimeout(6000);
  const errors=[],network=[];page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
    if(route.request().isNavigationRequest()&&route.request().url()==="https://inbox.example.invalid/")
      return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
    network.push(route.request().url());return route.abort();
  });
  await page.routeWebSocket("**/*",ws=>ws.close());
  await page.goto("https://inbox.example.invalid/");
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  const trigger=page.getByRole("button",{name:"Notifications",exact:true});
  const popup=page.getByRole("dialog",{name:"Notifications",exact:true});
  const close=popup.getByRole("button",{name:"Close notifications",exact:true});
  const clear=popup.getByRole("button",{name:"Clear notifications",exact:true});
  const entry=label=>popup.getByRole("button",{name:new RegExp(label)});
  const key=k=>page.keyboard.press(k);
  const focused=async loc=>assert.ok(await loc.evaluate(el=>el===document.activeElement));
  const description=()=>trigger.evaluate(el=>el.getAttribute("aria-describedby")?.split(/\s+/)
    .map(id=>document.getElementById(id)?.textContent.trim()).filter(Boolean).join(" "));
  const navigations=()=>page.evaluate(()=>window.navigations);
  await trigger.waitFor();
  assert.match(await description(),/12 unread messages/);
  assert.equal(await trigger.getByText("9+",{exact:true}).getAttribute("aria-hidden"),"true");
  await key("Tab");await focused(trigger);await key("Enter");
  await popup.waitFor();await focused(close);
  await key("Tab");await focused(entry("First fixture"));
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
  await entry("Viewing fixture").waitFor();await key("Tab");await focused(entry("Viewing fixture"));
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
  await key("Enter");await popup.waitFor();await focused(close);await key("Tab");await focused(entry("Navigate fixture"));
  await key("Enter");await popup.waitFor({state:"hidden"});
  assert.deepEqual(await navigations(),[{kind:"group",groupId:30}]);
  await focused(trigger);await key("Enter");await popup.waitFor();await key("Escape");
  await popup.waitFor({state:"hidden"});await focused(trigger);
  await page.evaluate(()=>window.next(40,401,1,"Leave inbox fixture"));
  await key("Enter");await popup.waitFor();await focused(close);await key("Tab");await focused(entry("Leave inbox fixture"));
  await key("Tab");await popup.waitFor({state:"hidden"});
  const elsewhere=page.getByRole("button",{name:"Elsewhere",exact:true});await focused(elsewhere);
  await page.evaluate(()=>window.revoke());await focused(elsewhere);
  assert.deepEqual(await navigations(),[{kind:"group",groupId:30}]);
  assert.deepEqual(await page.evaluate(()=>window.requests),[]);assert.deepEqual(network,[]);assert.deepEqual(errors,[]);
  console.log("Passed: accessible count, keyboard inbox close/clear, focus recovery for pruned/read events, explicit navigation and zero network/implicit actions.");
} finally {await browser.close()}
