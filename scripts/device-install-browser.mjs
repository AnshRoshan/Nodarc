// Synthetic browser-offer UI fixture: no actual installation, service worker,
// account, site requests or device operations. Actual Settings and UpdateBanner share the
// page-owned store; native beforeinstallprompt is a fixture event only.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
const require=createRequire(import.meta.url),{build}=require("esbuild");
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const bundle=await build({absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],define:{"process.env.NODE_ENV":'"production"'},
  stdin:{loader:"jsx",resolveDir:root,contents:`
    import React,{StrictMode} from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider,Flex} from "@chakra-ui/react";
    import theme from "./src/theme";
    import {InstallOffersContext} from "./src/InstallOnDevice";
    import Settings from "./src/Settings";
    import UpdateBanner from "./src/UpdateBanner";
    import {createInstallOffers} from "./src/installOffers";
    const f=globalThis.fixture={calls:[],offers:{}};
    const owner=createInstallOffers(window,{getSnapshot:()=>({kind:"workspace"}),subscribe:()=>()=>{}});
    f.offer=id=>{const event=new Event("beforeinstallprompt",{cancelable:true});
      let finish,reject;
      event.prompt=()=>{f.calls.push(id);return new Promise((resolve,fail)=>{finish=resolve;reject=fail})};
      let choice;event.userChoice=new Promise(resolve=>{choice=resolve});
      f.offers[id]={event,accept:outcome=>{choice({outcome});finish()},fail:()=>reject(Error("synthetic browser refusal"))};
      window.dispatchEvent(event);return event.defaultPrevented;};
    f.replay=id=>{window.dispatchEvent(f.offers[id].event);return owner.promptOnce(f.offers[id].event)};
    f.attempt=id=>owner.promptOnce(f.offers[id].event);
    f.installed=()=>window.dispatchEvent(new Event("appinstalled"));
    createRoot(document.getElementById("root")).render(<StrictMode><ChakraProvider theme={theme}>
      <InstallOffersContext.Provider value={owner}>
        <Flex w="100%" h="100dvh" minH={0} overflow="hidden" bg="surface.bg" color="ink.base">
          <Settings me={{email:"fictional@example.invalid",name:"Fictional member",role:"user",mfa:false}}
            onClose={()=>{}} onUpdated={()=>{}}/>
        </Flex>
        <UpdateBanner installOffers={owner}/>
      </InstallOffersContext.Provider>
    </ChakraProvider></StrictMode>);`},
  plugins:[{name:"inert-service-worker-hook",setup(b){b.onResolve({filter:/^virtual:pwa-register\/react$/},()=>({path:"worker",namespace:"synthetic-install"}));
    b.onLoad({filter:/.*/,namespace:"synthetic-install"},()=>({loader:"js",contents:'export function useRegisterSW(){return {needRefresh:[false,()=>{}],updateServiceWorker:async()=>{throw Error("unexpected update")}}}'}));}}],
});
if(process.argv.includes("--bundle-only")){console.log("PASS: bundled actual Settings and UpdateBanner with synthetic offer only");process.exit(0)}
const {chromium}=(()=>{try{return require("playwright")}catch{return require("playwright-core")}})();
const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM?{executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
try{
  for(const width of [320,390,1280]){
    const context=await browser.newContext({viewport:{width,height:740},isMobile:width<500,hasTouch:width<500,serviceWorkers:"block"});
    try{
      const page=await context.newPage(),url="https://device-install.example.invalid/",unexpected=[],errors=[];
      page.on("pageerror",e=>errors.push(e.message));await page.routeWebSocket("**/*",s=>{unexpected.push("socket");s.close()});
      await page.route("**/*",r=>r.request().isNavigationRequest()&&r.request().url()===url
        ?r.fulfill({contentType:"text/html",body:'<!doctype html><meta name="viewport" content="width=device-width"><style>html,body,#root{height:100%;margin:0}body{overflow:hidden}</style><div id="root"></div>'})
        :(unexpected.push(r.request().url()),r.abort()));
      await page.goto(url);await page.addScriptTag({content:bundle.outputFiles[0].text});
      const keyboard=width!==320; // narrow external keyboard plus touch-only 320px
      const panel=page.getByRole("region",{name:"Install on this device"}),status=panel.getByRole("status"),
        install=panel.getByRole("button",{name:"Install Nodarc",exact:true}),dismiss=page.getByRole("button",{name:"Dismiss install notice"}),
        appearance=page.getByRole("button",{name:"Appearance",exact:true}),profile=page.getByRole("button",{name:"Profile",exact:true}),
        calls=()=>page.evaluate(()=>fixture.calls);
      const openAppearance=async()=>{
        if(keyboard){await appearance.focus();await page.keyboard.press("Enter");}else await appearance.tap();
        await panel.getByRole("heading",{name:"Install on this device"}).waitFor();
        assert.equal(await appearance.getAttribute("aria-current"),"page");
      };
      await profile.waitFor();assert.equal(await panel.count(),0);
      await openAppearance();
      assert.match(await status.textContent(),/direct install prompt is not currently available/);
      await panel.getByText(/Your workspace still needs a connection to its server/).waitFor();
      assert.equal(await install.count(),0);assert.deepEqual(await calls(),[]);
      // Leave Settings' Appearance page, then dismiss the optional global notice.
      // Re-enter the real Settings section to recover the exact retained offer.
      await profile.click();await panel.waitFor({state:"hidden"});
      assert.equal(await page.evaluate(()=>fixture.offer(1)),true);
      await dismiss.waitFor();await dismiss.click();await dismiss.waitFor({state:"hidden"});
      await openAppearance();await install.waitFor();await install.scrollIntoViewIfNeeded();
      const geometry=await install.boundingBox();assert.ok(geometry&&geometry.height>=44&&geometry.x>=-1&&geometry.x+geometry.width<=width+1&&geometry.y>=-1&&geometry.y+geometry.height<=741);
      assert.equal(await install.evaluate(node=>{const r=node.getBoundingClientRect();return node.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));}),true,"Touch/keyboard control usable in actual Settings pane");
      assert.deepEqual(await calls(),[],"Dismissing the global notice neither prompts nor consumes the offer");
      if(keyboard){await install.focus();await page.keyboard.press("Enter");}else await install.tap();
      await panel.getByText(/Waiting for your browser's install prompt/).waitFor();
      assert.equal(await install.isDisabled(),true);assert.equal(await install.getAttribute("aria-busy"),"true");
      await page.evaluate(()=>fixture.attempt(1));assert.deepEqual(await calls(),[1]);
      await page.evaluate(()=>fixture.offers[1].accept("accepted"));
      await panel.getByText(/installation has not been confirmed/).waitFor();assert.equal(await install.count(),0);
      if(keyboard)assert.equal(await status.evaluate(node=>document.activeElement===node),true,"Consumed keyboard-install button restores status focus");
      await page.evaluate(()=>fixture.replay(1));assert.deepEqual(await calls(),[1]);
      // Both surfaces can offer the same event. Starting from the global
      // notice disables the Settings control until that same prompt settles.
      await page.evaluate(()=>fixture.offer(2));await dismiss.waitFor();
      const globalInstall=page.getByRole("button",{name:"Install",exact:true});
      await globalInstall.click();await panel.getByText(/Waiting for your browser's install prompt/).waitFor();
      assert.equal(await install.isDisabled(),true);assert.equal(await install.getAttribute("aria-busy"),"true");
      await page.evaluate(()=>fixture.attempt(2));assert.deepEqual(await calls(),[1,2]);
      await page.evaluate(()=>fixture.offers[2].fail());await panel.getByText(/install prompt could not be opened/).waitFor();
      await page.evaluate(()=>fixture.offer(3));await dismiss.waitFor();await dismiss.click();await install.click();
      await page.evaluate(()=>fixture.installed());await panel.getByText(/browser reported that this web app was installed/).waitFor();
      await page.evaluate(()=>fixture.offers[3].accept("accepted"));
      await panel.getByText(/browser reported that this web app was installed/).waitFor();assert.equal(await install.count(),0);
      assert.deepEqual(await calls(),[1,2,3]);assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
      console.log("PASS: actual install notice dismissal, Settings recovery, one-use native offer, honest confirmation",width);
    }finally{await context.close()}
  }
}finally{await browser.close()}
