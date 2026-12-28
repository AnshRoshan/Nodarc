// Mounted Settings acceptance against synthetic accounts; no real server.
// Requires esbuild, React/Chakra, Playwright and Chromium. The project's
// existing preference hooks run unchanged in an isolated browser context.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url);
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const { build }=require("esbuild"),{ chromium }=require("playwright");
const bundle=await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"',"import.meta.env.BASE_URL":'"/"'},
  stdin:{resolveDir:root,loader:"jsx",contents:`
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import Settings from "./src/Settings";
    import theme from "./src/theme";
    import {useState} from "react";
    const role=new URLSearchParams(location.search).get("role")||"user";
    const me={id:1,email:"fixture-user",name:"Fixture",role,mfa:false};
    window.requests=[];
    window.fetch=async(url,init)=>{window.requests.push([String(url),init?.method||"GET"]);
      return new Response(JSON.stringify({error:"Unexpected fixture request"}),{status:500})};
    createRoot(document.querySelector("#root")).render(<ChakraProvider theme={theme}>
      <Settings me={me} onClose={()=>{}} onUpdated={()=>{}}/>
    </ChakraProvider>);`}
});
const browser=await chromium.launch({headless:true,
  ...(process.env.NODARC_TEST_CHROMIUM?{executablePath:process.env.NODARC_TEST_CHROMIUM}:{})});
try {
  async function mount(role,width=390,height=260) {
    const page=await browser.newPage({viewport:{width,height},serviceWorkers:"block"});
    const errors=[];page.on("pageerror",e=>errors.push(e.message));
    page.setDefaultTimeout(6000);
    await page.route("**/*",route=>route.request().isNavigationRequest()&&route.request().url().startsWith("https://settings.example.invalid/")
      ?route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root" style="height:100vh;display:flex;overflow:hidden"></div>'}):route.abort());
    await page.routeWebSocket("**/*",ws=>ws.close());
    await page.goto("https://settings.example.invalid/?role="+role);
    await page.addScriptTag({content:bundle.outputFiles[0].text});
    const rail=page.getByRole("navigation",{name:"Settings sections"});
    await rail.waitFor();
    return {page,rail,errors};
  }
  const member=await mount("user");
  const {page,rail}=member;
  const button=name=>rail.getByRole("button",{name,exact:true});
  const panel=()=>page.getByRole("region",{name:/ settings$/});
  const key=k=>page.keyboard.press(k);
  const focus=async name=>assert.ok(await button(name).evaluate(el=>el===document.activeElement),name);
  assert.deepEqual(await rail.getByRole("button").evaluateAll(els=>els.map(el=>el.getAttribute("aria-label"))),
    ["Profile","Appearance","Editor","Keyboard","Security","Notifications"]);
  await key("Tab");await focus("Profile");
  assert.equal(await button("Profile").getAttribute("aria-current"),"page");
  assert.equal(await button("Profile").getAttribute("aria-controls"),await panel().getAttribute("id"));
  await key("Tab");await focus("Appearance");await key("Enter");
  assert.equal(await button("Appearance").getAttribute("aria-current"),"page");
  assert.equal(await button("Profile").getAttribute("aria-current"),null);
  await page.getByRole("heading",{name:"Appearance",exact:true}).waitFor();
  const themeButton=page.getByRole("button",{name:"One Dark",exact:true});
  await themeButton.focus();await key("Space");
  assert.equal(await themeButton.getAttribute("aria-pressed"),"true");
  // Carry a scroll position only within this section, not to the next view.
  await button("Appearance").focus();
  await panel().evaluate(el=>el.scrollTop=el.scrollHeight);
  assert.ok(await panel().evaluate(el=>el.scrollTop)>0);
  await key("Tab");await focus("Editor");await key("Enter");
  await page.getByRole("heading",{name:"Editor",exact:true}).waitFor();
  assert.equal(await panel().evaluate(el=>el.scrollTop),0);
  await focus("Editor");
  const minimap=page.getByLabel("Minimap",{exact:true});
  const before=await minimap.isChecked();await minimap.focus();await key("Space");
  assert.equal(await minimap.isChecked(),!before);
  const increase=page.getByRole("button",{name:"Increase editor font size",exact:true});
  const decrease=page.getByRole("button",{name:"Decrease editor font size",exact:true});
  await increase.focus();await key("Enter");await page.getByText("14px",{exact:true}).waitFor();
  await decrease.focus();await key("Space");await page.getByText("13px",{exact:true}).waitFor();
  await button("Notifications").focus();await key("Enter");
  assert.equal(await button("Notifications").getAttribute("aria-current"),"page");
  const sound=page.getByLabel("Notification sound",{exact:true});
  const soundBefore=await sound.isChecked();await sound.focus();await key("Space");
  assert.equal(await sound.isChecked(),!soundBefore);
  assert.ok(await page.getByLabel("In-app notifications",{exact:true}).count()>0);
  assert.deepEqual(await page.evaluate(()=>window.requests),[]);
  assert.deepEqual(member.errors,[]);
  await page.close();
  // Compact rail remains scrollable, role-filtered, and reachable using Tab.
  for(const [role,labels,width,height] of [
    ["admin",["Profile","Appearance","Editor","Keyboard","Security","Notifications","Activity","Org members"],320,220],
    ["root",["Profile","Appearance","Editor","Keyboard","Security","Notifications","Activity","Storage"],390,220],
    ["user",["Profile","Appearance","Editor","Keyboard","Security","Notifications"],1280,600],
  ]) {
    const {page,rail,errors}=await mount(role,width,height);
    assert.deepEqual(await rail.getByRole("button").evaluateAll(els=>els.map(el=>el.getAttribute("aria-label"))),labels);
    for(const name of labels) {
      await page.keyboard.press("Tab");
      const el=rail.getByRole("button",{name,exact:true});
      assert.ok(await el.evaluate(node=>node===document.activeElement),role+":"+name);
    }
    if(height===220) {
      const dimensions=await rail.evaluate(el=>({scrollTop:el.scrollTop,client:el.clientHeight,total:el.scrollHeight}));
      assert.ok(dimensions.total>dimensions.client && dimensions.scrollTop>0);
      const visible=await rail.getByRole("button",{name:labels.at(-1),exact:true}).evaluate(el=>{
        const b=el.getBoundingClientRect(),n=el.closest("nav").getBoundingClientRect();
        return b.top>=n.top-1 && b.bottom<=n.bottom+1;
      });
      assert.ok(visible,"bottom role-filtered section is visibly reachable");
    }
    assert.deepEqual(await page.evaluate(()=>window.requests),[]);
    assert.deepEqual(errors,[]);
    await page.close();
  }
  console.log("Passed: actual Settings navigation, short mobile rail, scroll reset, local preferences and role-filtered keyboard focus.");
} finally {await browser.close()}
