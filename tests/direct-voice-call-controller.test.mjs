import test from "node:test";
import assert from "node:assert/strict";
import { DirectVoiceCallController, directVoiceCallRequests } from "../src/directVoiceCallController.ts";
import { VOICE_CALL_REVIEW_CONSENT } from "../src/voiceCallPresentation.ts";

const consent=VOICE_CALL_REVIEW_CONSENT;
const id="a".repeat(64);
const wall=1_000_000;
const ringing=(role="caller")=>({id,role,state:"ringing",mode:"voice",expires_at:1060,events:[],next_cursor:0});
const accepted=(role="caller",events=[],cursor=0)=>({id,role,state:"accepted",mode:"voice",expires_at:4600,events,next_cursor:cursor+events.length});
const sdp="v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtcp-mux\r\na=fingerprint:sha-256 "+Array(32).fill("AA").join(":")+"\r\na=sendrecv\r\n";
const candidate=JSON.stringify({candidate:"candidate:1 1 udp 123 local.test 12345 typ host",sdpMid:"0",sdpMLineIndex:0,usernameFragment:null});
const event=(seq,kind,payload)=>({seq,kind,payload});
function fakeClock(){
  let at=0,serial=0;const pending=new Map();
  const clock={wall:()=>wall+at,mono:()=>at,schedule(fn,ms){const key=++serial;pending.set(key,{fn,at:at+ms});return()=>pending.delete(key);}};
  async function advance(ms){
    const end=at+ms;
    for(let guard=0;guard<1000;guard++){
      const next=Array.from(pending.entries()).filter(([,x])=>x.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];
      if(!next){at=end;await settle();return;}
      const [key,work]=next;pending.delete(key);at=work.at;work.fn();await settle();
    }
    throw Error("clock runaway");
  }
  return {clock,advance};
}
async function settle(){for(let i=0;i<30;i++)await Promise.resolve();}
function fixture(t,respond){
  const scopeAbort=new AbortController();let active=true,created=0;
  const req=[],mediaCalls=[],views=[];const {clock,advance}=fakeClock();
  const scope={viewerId:1,peerId:2,orgId:5,signal:scopeAbort.signal,isCurrent:()=>active};
  const factory=(grant,mediaScope,notify)=>{
    created++;mediaCalls.push(["create",grant.role]);
    let state={phase:"accepted",mic:"off",playback:"unavailable",canEnableMic:false,canPlayAudio:false};
    let sent=false;
    const emit=next=>{state={...state,...next};notify(state)};
    const media={
      snapshot:()=>state,open(){mediaCalls.push(["open"]);emit({phase:"negotiating",canEnableMic:true});return true;},
      async makeOffer(){mediaCalls.push(["offer"]);return {kind:"offer",payload:sdp};},
      async receiveOffer(payload){mediaCalls.push(["receiveOffer",payload]);return {kind:"answer",payload:sdp};},
      async receiveAnswer(){mediaCalls.push(["receiveAnswer"]);emit({phase:"connected",playback:"ready",canPlayAudio:true});return true;},
      acknowledgeDescription(kind){mediaCalls.push(["ack",kind]);return true;},
      takeCandidates(){if(sent)return [];sent=true;return [{kind:"candidate",payload:candidate}];},
      async receiveCandidate(){mediaCalls.push(["candidate"]);return true;},
      async enableMic(){mediaCalls.push(["mic"]);emit({mic:"on"});return true;},
      setMuted(value){mediaCalls.push(["mute",value]);return true;},
      async playAudio(){mediaCalls.push(["audio"]);return true;},stopAudio(){mediaCalls.push(["stopAudio"]);},
      checkTransport(){},end(){mediaCalls.push(["end"]);},dispose(){mediaCalls.push(["dispose"]);},
      scope:mediaScope,
    };
    return media;
  };
  const controller=new DirectVoiceCallController(scope,async(action,signal)=>{req.push(action??null);return respond(action,signal)},factory,v=>views.push(v),clock);
  t.after(()=>controller.dispose());
  return {controller,req,mediaCalls,views,advance,created:()=>created,lose(){active=false;scopeAbort.abort();}};
}
test("encrypted adapter confines actions to expected selected pair, no call data in URL",async()=>{
  const abort=new AbortController(),calls=[];
  const scope={viewerId:1,peerId:2,orgId:5,signal:abort.signal,isCurrent:()=>true};
  const request=directVoiceCallRequests(scope,async(...args)=>{calls.push(args);return {call:null}});
  await request(undefined,abort.signal);await request({action:"invite",consent},abort.signal);
  assert.equal(calls[0][0],"/api/dm-call?with=2&org=5");
  assert.deepEqual(calls[0][1].headers,{"X-Cortex-Call-Viewer":"1"});
  assert.deepEqual(calls[1][1].headers,{"X-Cortex-Call-Viewer":"1","X-Cortex-Call-Action":"1"});
  assert.deepEqual(calls[1][1].body,{action:"invite",consent});
  abort.abort();assert.throws(()=>request(undefined,abort.signal));
});
test("caller requires positive ring receipt and matching accepted poll, offers and cursor ACK, no automatic mic/audio",async t=>{
  let polls=0;
  const f=fixture(t,action=>{
    if(!action)return {call:accepted()};
    if(action.action==="invite")return {call:ringing()};
    if(action.action==="poll"){
      polls++;
      if(polls===1)return {call:accepted()};
      if(polls===2)return {call:accepted("caller",[event(1,"answer",sdp),event(2,"candidate",candidate)])};
      return {call:accepted("caller",[],2)};
    }
    if(action.action==="signal")return {ok:true};
    if(action.action==="hangup"){assert.ok(f.mediaCalls.some(x=>x[0]==="dispose"),"local media released first");return {call:null};}
    throw Error("unexpected");
  });
  f.controller.start();await f.advance(0);
  assert.equal(f.created(),0,"passive accepted state cannot resume");
  assert.equal(f.controller.current.phase,"idle");
  await f.controller.actions.invite(consent);
  assert.equal(f.created(),0);
  assert.equal(f.controller.current.phase,"ringing");
  await f.advance(0);
  assert.deepEqual(f.mediaCalls.slice(0,4).map(x=>x[0]),["create","open","offer","ack"]);
  assert.deepEqual(f.req.filter(x=>x?.action==="signal").map(x=>x.kind),["offer","candidate"]);
  await f.advance(1000);
  assert.equal(f.controller.current.phase,"connected");
  assert.ok(f.mediaCalls.some(x=>x[0]==="receiveAnswer"));
  assert.ok(f.mediaCalls.some(x=>x[0]==="candidate"));
  assert.equal(f.mediaCalls.some(x=>x[0]==="mic"||x[0]==="audio"),false);
  await f.advance(1000);assert.equal(f.req.filter(x=>x?.action==="poll").at(-1).cursor,2);
  const call={id,role:"caller"};
  f.controller.actions.enableMicrophone(call);await settle();f.controller.actions.playAudio(call);await settle();
  assert.ok(f.mediaCalls.some(x=>x[0]==="mic"));assert.ok(f.mediaCalls.some(x=>x[0]==="audio"));
  f.controller.actions.end(call);await settle();assert.equal(f.controller.current.phase,"ended");
  assert.equal(f.req.filter(x=>x?.action==="hangup").length,1);
});
test("incoming invite stays inert until reviewed Accept muted, processes offer then acknowledged answer then candidate",async t=>{
  const f=fixture(t,action=>{
    if(!action)return {call:ringing("callee")};
    if(action.action==="accept")return {call:accepted("callee")};
    if(action.action==="poll")return {call:accepted("callee",[event(1,"offer",sdp),event(2,"candidate",candidate)])};
    if(action.action==="signal")return {ok:true};
    throw Error("unexpected");
  });
  f.controller.start();await f.advance(0);
  assert.equal(f.controller.current.phase,"ringing");assert.equal(f.created(),0);
  await f.controller.actions.acceptMuted({id,role:"callee"},consent);
  assert.deepEqual(f.req.filter(x=>x?.action==="signal").map(x=>x.kind),["answer","candidate"]);
  assert.deepEqual(f.mediaCalls.map(x=>x[0]),["create","open","receiveOffer","ack","candidate"]);
  assert.equal(f.controller.current.phase,"negotiating");
  assert.equal(f.mediaCalls.some(x=>x[0]==="mic"),false);
  f.lose();assert.ok(f.mediaCalls.some(x=>x[0]==="dispose"));
});
test("malformed accepted mailbox never creates a peer and unconfirmed invite is never replayed",async t=>{
  const f=fixture(t,action=>{
    if(!action)return {call:accepted()};
    if(action.action==="invite")return {call:ringing()};
    if(action.action==="poll")return {call:accepted("caller",[event(2,"answer",sdp)])};
    throw Error("unexpected");
  });
  await f.controller.actions.invite(consent);await f.advance(0);
  assert.equal(f.created(),0);assert.equal(f.controller.current.phase,"error");
  const before=f.req.length;await f.advance(10000);assert.equal(f.req.length,before);
});
