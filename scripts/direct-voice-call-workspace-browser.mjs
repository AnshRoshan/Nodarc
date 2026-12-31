// Actual selected-DM ChatView with synthetic signaling, peer, media and audio.
// No real accounts, microphone, browser peer connection, or network.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
const require=createRequire(import.meta.url),{build}=require("esbuild");
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const result=await build({
  absWorkingDir:root,bundle:true,write:false,jsx:"automatic",target:"es2022",
  nodePaths:[dirname(dirname(require.resolve("react/package.json")))],
  define:{"process.env.NODE_ENV":'"production"'},
  stdin:{resolveDir:root,loader:"jsx",contents:`
    import React,{useState} from "react";
    import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import theme from "./src/theme";
    import ChatView,{DEFAULT_PREFS} from "./src/ChatView";
    const f=globalThis.voiceFixture;
    class Track extends EventTarget {
      constructor(){super();this.kind="audio";this.readyState="live";this.enabled=true;this.stops=0;}
      stop(){this.stops++;this.readyState="ended";}
    }
    class Peer extends EventTarget{
      constructor(config){super();f.peers.push(this);f.configs.push(config);this.transceivers=[];this.connectionState="new";this.iceConnectionState="new";this.closed=0;}
      addTransceiver(kind){if(kind!=="audio")throw Error("Only audio");const receiver={track:new Track()};
        const sender={track:null,replaceTrack:async track=>{sender.track=track;f.replacements++;}};
        const tx={receiver,sender,direction:"sendrecv"};this.transceivers.push(tx);return tx;}
      getTransceivers(){return this.transceivers;} getReceivers(){return this.transceivers.map(t=>t.receiver);}
      async setRemoteDescription(d){if(d.type==="offer")this.addTransceiver("audio");
        this.dispatchEvent(Object.assign(new Event("track"),{track:this.transceivers[0].receiver.track}));}
      async createAnswer(){return {type:"answer",sdp:f.sdp};}
      async setLocalDescription(){this.connectionState="connected";this.iceConnectionState="connected";this.dispatchEvent(new Event("connectionstatechange"));}
      async addIceCandidate(){}
      async getStats(){return new Map();}
      close(){this.closed++;this.connectionState="closed";}
    }
    window.RTCPeerConnection=Peer;
    window.MediaStream=class {constructor(tracks){this.tracks=tracks;}getTracks(){return this.tracks;}};
    Object.defineProperty(navigator,"mediaDevices",{value:{getUserMedia:constraints=>{
      f.permissions.push(constraints);
      if(constraints.video!==false)return new Promise(resolve=>{f.finishPendingVoice=()=>{const track=new Track();f.noteTrack=track;resolve(new MediaStream([track]));};});
      const track=new Track();f.callTrack=track;return Promise.resolve(new MediaStream([track]));
    }}});
    Object.defineProperty(HTMLMediaElement.prototype,"srcObject",{configurable:true,get(){return this._voiceStream??null},set(value){this._voiceStream=value}});
    HTMLMediaElement.prototype.play=function(){f.played.push(this.srcObject?"call":"note");this.dispatchEvent(new Event("play"));return Promise.resolve()};
    HTMLMediaElement.prototype.pause=function(){f.paused.push(this.srcObject?"call":"note");this.dispatchEvent(new Event("pause"))};
    const me={id:1,name:"Ari",email:"ari@example.invalid",role:"user",mfa:false};
    const peer={id:2,name:"Mira",email:"mira@example.invalid",role:"user"};
    function Fixture(){
      const [dm,setDm]=useState(true);f.setDm=setDm;
      return <div style={{display:"flex",height:"100dvh",flexDirection:"column"}}><ChatView
        me={me} members={[me,peer]} orgId={5} viewerScope="user:1" groupId={7} target={dm?{kind:"dm",userId:2}:{kind:"group"}}
        groupName="Studio" prefs={DEFAULT_PREFS} onSeen={id=>f.seen.push(id)} onPrefsChange={()=>{}}/></div>;
    }
    createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}><Fixture/></ChakraProvider>);
  `},
  plugins:[{name:"synthetic-voice-signaling",setup(b){
    b.onResolve({filter:/^\.\/crypto$/},()=>({path:"crypto",namespace:"fixture"}));
    b.onLoad({filter:/.*/,namespace:"fixture"},()=>({resolveDir:resolve(root,"src"),contents:`
      export * from "./crypto.ts";
      const id="a".repeat(64),sdp=["v=0","m=audio 9 UDP/TLS/RTP/SAVPF 111","a=rtcp-mux","a=fingerprint:sha-256 "+Array(32).fill("AA").join(":"),"a=sendrecv",""].join("\\r\\n");
      const f=globalThis.voiceFixture={id,sdp,actions:[],probes:[],peers:[],configs:[],permissions:[],replacements:0,played:[],paused:[],seen:[],unexpected:[],accepted:false,newTail:false};
      const expires=Math.floor(Date.now()/1000)+3000;
      const call=(state,events=[],cursor=0)=>({id,role:"callee",state,mode:"voice",expires_at:expires,events,next_cursor:cursor+events.length});
      const row=(id,body)=>({id,body,author:"Mira",email:"mira@example.invalid",created_at:id,reactions:[]});
      export async function encFetch(path,opts){
        if((path.startsWith("/api/dm?")||path.startsWith("/api/chat?"))&&opts.method==="GET")
          return {messages:[row(1,"First fixture"),row(2,"[Voice note](/api/chat-image/12?name=voice.webm)"),...(f.newTail?[row(3,"New fixture")]:[])]};
        if(path.startsWith("/api/dm-transfer?")&&opts.method==="GET")return {transfer:null};
        if(path==="/api/group-agents/7"&&opts.method==="GET")return {kind:"external_agent",state:"not_enrolled",turn:null};
        if(path==="/api/dm-call?with=2&org=5"){
          if(opts.headers["X-Cortex-Call-Viewer"]!=="1"||opts.signal.aborted)throw Error("Wrong scoped request");
          if(opts.method==="GET"){f.probes.push(path);return {call:call(f.accepted?"accepted":"ringing")};}
          if(opts.headers["X-Cortex-Call-Action"]!=="1")throw Error("Missing action");
          const a=opts.body;f.actions.push(a);
          if(a.action==="accept"&&a.id===id&&a.consent==="direct-voice-ip-v1"){
            f.accepted=true;return {call:call("accepted")};
          }
          if(a.action==="poll"&&f.accepted)return {call:call("accepted",a.cursor===0?[{seq:1,kind:"offer",payload:sdp}]:[],a.cursor)};
          if(a.action==="signal"&&a.kind==="answer")return {ok:true};
          if(a.action==="hangup"&&a.id===id){f.accepted=false;return {call:null};}
        }
        f.unexpected.push([path,opts.method]);throw Error("Unexpected encrypted fixture request");
      }
    `}));
  }}],
});
if(process.argv.includes("--bundle-only")){
  console.log("PASS: bundled real ChatView selected-DM voice-call synthetic fixture");
}else{
const {chromium}=(()=>{try{return require("playwright")}catch{return require("playwright-core")}})();
const browser=await chromium.launch({headless:true,...(process.env.CORTEX_TEST_CHROMIUM?{executablePath:process.env.CORTEX_TEST_CHROMIUM}:{})});
try{
  for(const width of [320,1280]){
    const context=await browser.newContext({viewport:{width,height:800},isMobile:width===320,hasTouch:width===320,serviceWorkers:"block"});
    try{
      const page=await context.newPage(),url="https://voice-workspace.example.invalid/",errors=[],unexpected=[];
      page.on("pageerror",e=>errors.push(e.message));await page.routeWebSocket("**/*",s=>s.close());
      await page.route("**/*",route=>{
        const req=route.request(),path=new URL(req.url()).pathname;
        if(req.isNavigationRequest()&&req.url()===url)return route.fulfill({contentType:"text/html",body:'<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>'});
        if(req.method()==="GET"&&req.url()==="https://voice-workspace.example.invalid/api/presence?org=5")return route.fulfill({json:{presence:[]}});
        if(req.method()==="GET"&&path==="/api/chat-image/12")return route.fulfill({body:"fixture",contentType:"audio/webm"});
        if(req.method()==="POST"&&req.url()==="https://voice-workspace.example.invalid/api/dm/typing?with=2&org=5")return route.fulfill({json:{ok:true}});
        unexpected.push(req.url());return route.abort();
      });
      await page.goto(url);await page.addScriptTag({content:result.outputFiles[0].text});
      const f=()=>page.evaluate(()=>({actions:voiceFixture.actions,probes:voiceFixture.probes.length,permissions:voiceFixture.permissions,
        peers:voiceFixture.peers.length,played:voiceFixture.played,paused:voiceFixture.paused,seen:voiceFixture.seen}));
      const incoming=page.getByRole("button",{name:"Incoming voice call from Mira",exact:true});
      const panel=page.getByRole("dialog",{name:"Voice call · Mira",exact:true});
      const btn=name=>panel.getByRole("button",{name,exact:true});
      await incoming.waitFor();assert.equal(await panel.count(),0);
      assert.deepEqual((await f()).permissions,[]);assert.equal((await f()).peers,0);
      const box=await incoming.boundingBox();assert.ok(box.x>=0&&box.x+box.width<=width+1, "Call entry fits viewport");
      const composer=page.getByPlaceholder("Message Mira…",{exact:true});
      await composer.fill("Retain this fictional text");
      // A deliberately pending voice-note permission may not overlap opening a call.
      await page.getByRole("button",{name:"Record voice note",exact:true}).click();
      await page.getByRole("button",{name:"Discard voice note",exact:true}).waitFor();
      await incoming.click();assert.equal(await panel.count(),0);
      await page.getByRole("button",{name:"Discard voice note",exact:true}).click();
      await page.evaluate(()=>voiceFixture.finishPendingVoice());
      await page.waitForFunction(()=>voiceFixture.noteTrack?.stops>0);
      await page.getByRole("button",{name:"Play voice note",exact:true}).click();
      await incoming.click();await panel.waitFor();
      assert.ok((await f()).paused.includes("note"),"Call review pauses the existing preview");
      assert.equal(await page.locator('button[aria-label^="Direct file transfer"]').count(),0);
      const before=(await f()).seen;
      await page.evaluate(()=>voiceFixture.newTail=true);
      await page.locator('[data-chat-row="3"]').waitFor({state:"attached"});
      assert.deepEqual((await f()).seen,before,"No read marker while call review covers chat");
      const check=panel.getByRole("checkbox",{name:"I understand the direct connection disclosure.",exact:true});
      const consentLabel=panel.getByText("I understand the direct connection disclosure.",{exact:true});
      assert.equal(await check.isChecked(),false);
      assert.equal(await btn("Accept muted").isDisabled(),true);
      if(width===320)await consentLabel.tap();else await consentLabel.click();
      assert.equal(await check.isChecked(),true);assert.equal(await btn("Accept muted").isEnabled(),true);
      await btn("Accept muted").click();
      await panel.getByText("Voice connected",{exact:true}).waitFor();
      const ready=await f();
      assert.equal(ready.peers,1);
      assert.deepEqual(ready.actions.slice(0,3).map(x=>x.action),["accept","poll","signal"]);
      assert.deepEqual(ready.permissions,[{audio:true}],"Accept muted did not request call microphone");
      await btn("Enable microphone").click();await panel.getByText("On",{exact:true}).waitFor();
      assert.deepEqual((await f()).permissions,[{audio:true},{audio:true,video:false}]);
      await btn("Play call audio").click();await panel.getByText("Playing call audio.",{exact:true}).waitFor();
      assert.ok((await f()).played.includes("call"));
      await btn("End call").click();await panel.getByText("Call ended",{exact:true}).waitFor();
      const ended=await page.evaluate(()=>({closed:voiceFixture.peers[0].closed,stops:voiceFixture.callTrack.stops,
        streams:[...document.querySelectorAll("audio")].filter(x=>!!x.srcObject).length,actions:voiceFixture.actions}));
      assert.ok(ended.closed>0&&ended.stops>0&&ended.streams===0);
      assert.equal(ended.actions.filter(x=>x.action==="hangup").length,1);
      await btn("Close panel").click();await panel.waitFor({state:"hidden"});
      assert.equal(await composer.inputValue(),"Retain this fictional text");
      const after=(await f()).actions.length;
      await page.evaluate(()=>voiceFixture.setDm(false));
      await page.getByPlaceholder("Message the group…",{exact:true}).waitFor();
      assert.equal(await page.getByRole("button",{name:/voice call with Mira|Incoming voice call from Mira/}).count(),0);
      assert.equal((await f()).actions.length,after);
      assert.deepEqual(await page.evaluate(()=>voiceFixture.unexpected),[]);
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
      console.log("PASS: scoped actual DM call UI, consent, media exclusion, local teardown and draft retention",width);
    }finally{await context.close();}
  }
}finally{await browser.close();}
}
