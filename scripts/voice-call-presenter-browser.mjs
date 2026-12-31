// Pure presentation fixture: synthetic controller views/action log only.
// It never creates a peer connection, uses a microphone, or sends signaling.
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
    import React,{useState} from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import theme from "./src/theme";
    import DirectDmCallControl from "./src/DirectDmCallControl";
    const fixture=globalThis.fixture={actions:[],forbidden:[]};
    // A test-only tripwire. No real media, peer or account ever exists.
    Object.defineProperty(navigator,"mediaDevices",{value:{getUserMedia:()=>{fixture.forbidden.push("capture");throw Error("capture prohibited")}}});
    window.RTCPeerConnection=class {constructor(){fixture.forbidden.push("peer");throw Error("peer prohibited")}};
    const callbacks=Object.fromEntries(["invite","acceptMuted","decline","cancel","end","enableMicrophone","setMuted","playAudio","stopAudio"]
      .map(name=>[name,(...args)=>fixture.actions.push([name,...args])]));
    function App(){
      const [view,setView]=useState({phase:"idle"}),[scope,setScope]=useState("scope-1"),[enabled,setEnabled]=useState(true);
      fixture.setView=setView;fixture.setScope=setScope;fixture.setEnabled=setEnabled;
      return <header style={{display:"flex",alignItems:"center",gap:8,padding:8}}>
        <div style={{minWidth:0,flex:1}}>Fictional teammate</div>
        <DirectDmCallControl peerLabel="Mira" scopeKey={scope} enabled={enabled} supported={true} view={view} actions={callbacks}/>
      </header>;
    }
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}><App/></ChakraProvider>);
  `},
});
if(process.argv.includes("--bundle-only")){
  console.log("PASS: bundled independent voice-only call presenter");
}else{
const {chromium}=(()=>{try{return require("playwright")}catch{return require("playwright-core")}})();
const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM
  ?{executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
try{
  for(const width of [320,1280]){
    const mobile=width===320,context=await browser.newContext({viewport:{width,height:800},isMobile:mobile,hasTouch:mobile,serviceWorkers:"block"});
    try{
      const page=await context.newPage(),url="https://voice-presenter.example.invalid/",unexpected=[],errors=[];
      page.on("pageerror",e=>errors.push(e.message));
      await page.routeWebSocket("**/*",s=>{unexpected.push("socket");s.close()});
      await page.route("**/*",r=>r.request().isNavigationRequest()&&r.request().url()===url
        ?r.fulfill({contentType:"text/html",body:'<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>'})
        :(unexpected.push(r.request().url()),r.abort()));
      await page.goto(url);await page.addScriptTag({content:bundle.outputFiles[0].text});
      const caller={id:"a".repeat(64),role:"caller"},callee={id:"b".repeat(64),role:"callee"};
      const consent="direct-voice-ip-v1";
      const view=v=>page.evaluate(next=>fixture.setView(next),v);
      const actions=()=>page.evaluate(()=>fixture.actions.slice());
      const idle=page.getByRole("button",{name:"Voice call with Mira",exact:true});
      const incoming=page.getByRole("button",{name:"Incoming voice call from Mira",exact:true});
      const panel=page.getByRole("dialog",{name:"Voice call · Mira",exact:true});
      const check=panel.getByRole("checkbox",{name:"I understand the direct connection disclosure.",exact:true});
      const btn=name=>panel.getByRole("button",{name,exact:true});
      const status=text=>panel.getByText(text,{exact:true}).waitFor();
      const focused=locator=>locator.evaluate(n=>document.activeElement===n);
      const tap=async locator=>mobile?locator.tap():locator.click();
      const reviewConsent=async(keyboard=false)=>{
        assert.equal(await check.isChecked(),false);
        if(keyboard){
          await check.focus();assert.ok(await focused(check));
          await check.press("Space");
        }else{
          // Chakra's native input is visually covered by its visible control.
          // Activate the real label instead of forcing a click on the input.
          await tap(panel.getByText("I understand the direct connection disclosure.",{exact:true}));
        }
        assert.equal(await check.isChecked(),true);
      };
      const mediaView=(phase,call,microphone,playback,canEnableMicrophone=true)=>({phase,call,microphone,playback,canEnableMicrophone,canPlayAudio:playback==="ready"||playback==="blocked"});
      await idle.waitFor();const icon=await idle.boundingBox();
      assert.ok(mobile?icon.width>=44&&icon.height>=44:icon.width<=36&&icon.height<=36);
      await idle.press("Enter");await panel.waitFor();
      await status("Review voice call");assert.equal(await btn("Start voice call").isDisabled(),true);
      assert.deepEqual(await actions(),[]);
      await page.keyboard.press("Escape");await panel.waitFor({state:"hidden"});assert.ok(await focused(idle));
      await tap(idle);await panel.waitFor();await reviewConsent();assert.equal(await btn("Start voice call").isEnabled(),true);await tap(btn("Start voice call"));
      assert.deepEqual(await actions(),[["invite",consent]]);
      // A click cannot fabricate progress or a media connection.
      await status("Review voice call");assert.equal(await btn("Start voice call").isDisabled(),true);
      await view({phase:"inviting"});await status("Requesting a call…");
      await view({phase:"ringing",call:caller});await status("Waiting for acceptance · audio not connected");
      assert.equal(await btn("Enable microphone").count(),0);
      await tap(btn("Cancel call"));assert.deepEqual((await actions()).at(-1),["cancel",caller]);
      await view({phase:"ended"});await tap(btn("Close panel"));await panel.waitFor({state:"hidden"});
      // A discovered invitation never auto-opens the panel or captures media.
      const before=await actions();await view({phase:"ringing",call:callee});await incoming.waitFor();
      assert.equal(await panel.count(),0);assert.deepEqual(await actions(),before);
      assert.equal(await page.getByRole("status").textContent(),"Incoming voice call from Mira");
      await tap(incoming);await panel.waitFor();assert.equal(await btn("Accept muted").isDisabled(),true);
      await tap(btn("Decline"));assert.deepEqual((await actions()).at(-1),["decline",callee]);
      await view({phase:"idle"});await page.keyboard.press("Escape");await panel.waitFor({state:"hidden"});
      await view({phase:"ringing",call:callee});await tap(incoming);await panel.waitFor();
      assert.equal(await check.isChecked(),false);await reviewConsent();
      // Replacing an invitation invalidates the old disclosure review.
      const replacement={id:"c".repeat(64),role:"callee"};
      await view({phase:"ringing",call:replacement});
      await page.waitForFunction(()=>document.querySelector('input[type="checkbox"]')?.checked===false);
      assert.equal(await btn("Accept muted").isDisabled(),true);await reviewConsent(true);assert.equal(await btn("Accept muted").isEnabled(),true);await tap(btn("Accept muted"));
      assert.deepEqual((await actions()).at(-1),["acceptMuted",replacement,consent]);
      assert.equal((await actions()).some(a=>a[0]==="enableMicrophone"),false);
      await view(mediaView("accepted",replacement,"off","unavailable",false));
      await status("Call accepted · audio not connected");assert.equal(await btn("Enable microphone").isDisabled(),true);
      await view(mediaView("negotiating",replacement,"off","unavailable",true));await status("Connecting audio…");
      await tap(btn("Enable microphone"));assert.deepEqual((await actions()).at(-1),["enableMicrophone",replacement]);
      await view(mediaView("negotiating",replacement,"requesting","unavailable"));await status("Waiting for permission…");
      await page.keyboard.press("Escape");assert.ok(await focused(btn("End call")),"Active Escape focuses explicit End");
      await view(mediaView("connected",replacement,"on","ready"));await status("Voice connected");
      await tap(btn("Mute microphone"));assert.deepEqual((await actions()).at(-1),["setMuted",replacement,true]);
      await tap(btn("Play call audio"));assert.deepEqual((await actions()).at(-1),["playAudio",replacement]);
      await view(mediaView("connected",replacement,"muted","blocked"));await tap(btn("Unmute microphone"));
      assert.deepEqual((await actions()).at(-1),["setMuted",replacement,false]);
      await view(mediaView("connected",replacement,"muted","playing"));
      await tap(btn("Stop call audio"));assert.deepEqual((await actions()).at(-1),["stopAudio",replacement]);
      assert.equal(await panel.getByRole("button",{name:/camera|video/i}).count(),0,"No camera/video action exists");
      await btn("End call").scrollIntoViewIfNeeded();
      const end=await btn("End call").boundingBox(),modal=await panel.boundingBox();
      assert.ok(end.height>=44&&end.x>=0&&end.x+end.width<=width+1&&end.y>=0&&end.y+end.height<=801);
      assert.ok(modal.x>=0&&modal.x+modal.width<=width+1);
      await tap(btn("End call"));assert.deepEqual((await actions()).at(-1),["end",replacement]);
      await view({phase:"ending",call:replacement,microphone:"off",playback:"unavailable",canEnableMicrophone:false,canPlayAudio:false});
      await status("Ending call…");
      await view({phase:"ended"});await tap(btn("Close panel"));await panel.waitFor({state:"hidden"});
      await view({phase:"idle"});await tap(idle);await panel.waitFor();await reviewConsent(true);
      const prior=await actions();
      await page.evaluate(()=>fixture.setScope("fresh-incarnation"));await panel.waitFor({state:"hidden"});
      assert.deepEqual(await actions(),prior,"Scope remount cannot emit control actions");
      await tap(idle);await panel.waitFor();assert.equal(await check.isChecked(),false);
      await page.evaluate(()=>fixture.setEnabled(false));await panel.waitFor({state:"hidden"});assert.equal(await idle.count(),0);
      assert.deepEqual(await page.evaluate(()=>fixture.forbidden),[]);
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
      console.log("PASS: synthetic voice-only presenter, consent, focus and control events",width);
    }finally{await context.close();}
  }
}finally{await browser.close();}
}
