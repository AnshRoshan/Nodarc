// Independent owner/adapter QA: no actual media objects, requests or timers.
// Tests exercise session-incarnation fences and mailbox/terminal ordering.
import test from "node:test";
import assert from "node:assert/strict";
import {DirectVoiceCallController,directVoiceCallRequests} from "../src/directVoiceCallController.ts";

const consent="direct-voice-ip-v1";
const id="a".repeat(64),otherId="b".repeat(64);
const ref=role=>({id,role});
const fp=Array(32).fill("AB").join(":");
const SDP=`v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtcp-mux\r\na=fingerprint:sha-256 ${fp}\r\na=sendrecv\r\n`;
const ICE=JSON.stringify({candidate:"candidate:1 1 udp 2122260223 192.0.2.1 5000 typ host",sdpMid:"0",sdpMLineIndex:0});
const sig=(kind,payload)=>({kind,payload});
const evt=(seq,kind,payload)=>({seq,kind,payload});
function response(role,state,events=[],cursor=0,overrides={}){
  return {call:{id,role,state,mode:"voice",expires_at:state==="ringing"?1060:4600,events,next_cursor:cursor+events.length,...overrides}};
}
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject};};
async function settle(){for(let i=0;i<4;i++)await new Promise(resolve=>setImmediate(resolve));}
function fakeClock(){
  let mono=0,wall=1_000_000;const timers=[];
  return {wall:()=>wall,mono:()=>mono,
    schedule(fn,ms){const item={fn,at:mono+ms,cancelled:false};timers.push(item);return()=>item.cancelled=true;},
    async advance(ms){mono+=ms;wall+=ms;
      for(let count=0;count<100;count++){
        const due=timers.filter(t=>!t.cancelled&&t.at<=mono).sort((a,b)=>a.at-b.at)[0];
        if(!due)break;due.cancelled=true;due.fn();await settle();
        if(count===99)throw new Error("Unexpected continuous rescheduling");
      }
      await settle();
    },
  };
}
function harness(handler,{candidateQueue=[],openHook}={}){
  const clock=fakeClock(),scopeAbort=new AbortController(),log=[],calls=[],medias=[],views=[];
  let admitted=true;
  const scope={viewerId:1,peerId:2,orgId:5,signal:scopeAbort.signal,isCurrent:()=>admitted};
  const request=(action,signal)=>{
    calls.push({action,signal});
    log.push(action?.action==="signal"?"signal:"+action.kind:"request:"+(action?.action??"status"));
    return handler(action,signal,calls);
  };
  const factory=(grant,lifetime,changed)=>{
    log.push("factory");assert.equal(grant.state,"accepted");assert.equal(lifetime.isCurrent(),true);
    let state={phase:"accepted",mic:"off",playback:"unavailable",transport:"unknown",canEnableMic:true,canPlayAudio:false,reason:null};
    const queue=candidateQueue.slice();
    const m={
      grant,lifetime,closed:false,
      snapshot:()=>state,
      setState(patch){state={...state,...patch};changed(state);},
      open(){log.push("media.open");m.setState({phase:"negotiating"});openHook?.(m);return !m.closed;},
      makeOffer:async()=>{log.push("media.offer");return sig("offer",SDP);},
      receiveOffer:async payload=>{assert.equal(payload,SDP);log.push("media.receiveOffer");return sig("answer",SDP);},
      receiveAnswer:async payload=>{assert.equal(payload,SDP);log.push("media.receiveAnswer");return true;},
      acknowledgeDescription(kind){log.push("media.ack:"+kind);return true;},
      receiveCandidate:async payload=>{assert.equal(payload,ICE);log.push("media.receiveCandidate");return true;},
      takeCandidates(){log.push("media.drain");return queue.splice(0,queue.length);},
      enableMic:async()=>{log.push("media.mic");return true;},
      setMuted:muted=>{log.push("media.mute:"+muted);return true;},
      playAudio:async()=>{log.push("media.play");return true;},
      stopAudio(){log.push("media.stopAudio");},
      dispose(){if(m.closed)return;m.closed=true;log.push("media.dispose");
        m.setState({phase:"ended",mic:"off",playback:"unavailable",canEnableMic:false,canPlayAudio:false});},
    };
    lifetime.signal.addEventListener("abort",()=>m.dispose(),{once:true});
    medias.push(m);return m;
  };
  const controller=new DirectVoiceCallController(scope,request,factory,view=>{views.push(view);log.push("view:"+view.phase)},clock);
  return {controller,clock,scopeAbort,log,calls,medias,views,lose(){admitted=false;scopeAbort.abort();}};
}
function baseCaller(action){
  if(action?.action==="invite")return response("caller","ringing");
  if(action===undefined)return response("caller","accepted");
  if(action.action==="poll")return response("caller","accepted",[],action.cursor);
  if(action.action==="signal")return {ok:true};
  if(action.action==="hangup")return {call:null};
  throw new Error("Unexpected synthetic request");
}
async function callerReady(h){
  await h.controller.invite(consent);
  assert.equal(h.controller.current.phase,"ringing");
  await h.clock.advance(0);
  assert.equal(h.medias.length,1);
  assert.equal(h.controller.current.phase,"negotiating");
}
const writes=h=>h.calls.map(c=>c.action).filter(Boolean);

test("a passive accepted status cannot be adopted as local consent, even with same current DM",async()=>{
  for(const role of ["caller","callee"]){
    const h=harness(action=>{assert.equal(action,undefined);return response(role,"accepted");});
    h.controller.start();await h.clock.advance(0);
    assert.equal(h.controller.current.phase,"idle");assert.equal(h.medias.length,0);assert.deepEqual(writes(h),[]);
    h.controller.dispose();
  }
});

test("invite/accept receipts superseded by selected DM incarnation do not resurrect media or send terminal mutations",async()=>{
  const pending=deferred();
  const a=harness(action=>{assert.equal(action.action,"invite");return pending.promise;});
  const oldInvite=a.controller.invite(consent);await settle();
  assert.equal(a.controller.current.phase,"inviting");
  a.lose();
  // Same numeric DM IDs, but a distinct lifecycle and no inherited consent.
  const fresh=harness(action=>{assert.equal(action,undefined);return response("caller","accepted");});
  fresh.controller.start();await fresh.clock.advance(0);
  pending.resolve(response("caller","ringing"));
  await oldInvite;await settle();
  assert.equal(a.medias.length,0);assert.equal(fresh.medias.length,0);
  assert.deepEqual(writes(a).map(a=>a.action),["invite"]);
  assert.deepEqual(writes(fresh),[]);
  fresh.controller.dispose();

  const pendingAccept=deferred();
  const b=harness(action=>action===undefined?response("callee","ringing"):pendingAccept.promise);
  b.controller.start();await b.clock.advance(0);
  const oldAccept=b.controller.acceptMuted(ref("callee"),consent);
  await settle();b.lose();pendingAccept.resolve(response("callee","accepted"));
  await oldAccept;await settle();
  assert.equal(b.medias.length,0);assert.deepEqual(writes(b).map(a=>a.action),["accept"]);
});

test("own ringing receipt and accepted GET still require an actual accepted POST poll",async()=>{
  const heartbeat=deferred();
  const h=harness(action=>action?.action==="poll"?heartbeat.promise:baseCaller(action));
  await h.controller.invite(consent);await h.clock.advance(0);
  assert.equal(h.medias.length,0);
  assert.deepEqual(writes(h).map(a=>a.action),["invite","poll"]);
  heartbeat.resolve(response("caller","accepted"));await settle();
  assert.equal(h.medias.length,1);
  assert.deepEqual(h.log.filter(x=>x==="factory"||x==="media.open"||x==="media.offer"||x==="signal:offer"||x==="media.ack:offer"),
    ["factory","media.open","media.offer","signal:offer","media.ack:offer"]);
  h.controller.dispose();
});

test("late accepted heartbeat after local expiry cannot revive closed peer or renew another call",async()=>{
  let polls=0;
  const late=deferred();
  const h=harness(action=>action?.action==="poll"&&++polls>1?late.promise:baseCaller(action));
  await callerReady(h);h.medias[0].setState({phase:"connected"});
  await h.clock.advance(1000);
  assert.equal(polls,2);assert.equal(h.medias[0].closed,false);
  await h.clock.advance(5001);
  assert.equal(h.medias[0].closed,true);assert.equal(h.controller.current.phase,"error");
  const before=h.calls.length;
  late.resolve(response("caller","accepted",[evt(1,"answer",SDP)]));
  await settle();await h.clock.advance(10_000);
  assert.equal(h.medias.length,1);assert.equal(h.calls.length,before);
  assert.equal(h.log.includes("media.receiveAnswer"),false);
});

test("callee applies offer and positively acknowledged answer before candidate and cursor",async()=>{
  const ack=deferred();let polls=0;
  const h=harness(action=>{
    if(action===undefined)return response("callee","ringing");
    if(action.action==="accept")return response("callee","accepted");
    if(action.action==="poll"){
      if(++polls===1)return response("callee","accepted",[evt(1,"offer",SDP),evt(2,"candidate",ICE)]);
      assert.equal(action.cursor,2);return response("callee","accepted",[],2);
    }
    if(action.action==="signal"){assert.equal(action.kind,"answer");return ack.promise;}
    throw new Error("Unexpected synthetic action");
  });
  h.controller.start();await h.clock.advance(0);
  const accepting=h.controller.acceptMuted(ref("callee"),consent);await settle();
  assert.equal(h.log.includes("media.receiveOffer"),true);
  assert.equal(h.log.includes("signal:answer"),true);
  assert.equal(h.log.includes("media.receiveCandidate"),false);
  assert.equal(h.log.includes("media.ack:answer"),false);
  ack.resolve({ok:true});await accepting;await settle();
  assert.deepEqual(h.log.filter(x=>x==="media.receiveOffer"||x==="signal:answer"||x==="media.ack:answer"||x==="media.receiveCandidate"),
    ["media.receiveOffer","signal:answer","media.ack:answer","media.receiveCandidate"]);
  await h.clock.advance(1000);assert.equal(polls,2);
  h.controller.dispose();
});

test("uncertain answer or candidate send closes immediately and never processes later data",async()=>{
  const callee=harness(action=>{
    if(action===undefined)return response("callee","ringing");
    if(action.action==="accept")return response("callee","accepted");
    if(action.action==="poll")return response("callee","accepted",[evt(1,"offer",SDP),evt(2,"candidate",ICE)]);
    if(action.action==="signal")return {ok:false};
  });
  callee.controller.start();await callee.clock.advance(0);
  await callee.controller.acceptMuted(ref("callee"),consent);
  assert.equal(callee.medias[0].closed,true);assert.equal(callee.controller.current.phase,"error");
  assert.equal(callee.log.includes("media.receiveCandidate"),false);
  assert.equal(writes(callee).filter(a=>a.action==="signal").length,1);
  await callee.clock.advance(10000);
  assert.equal(writes(callee).filter(a=>a.action==="poll").length,1);

  const caller=harness(action=>action?.action==="signal"&&action.kind==="candidate"?{ok:false}:baseCaller(action),
    {candidateQueue:[sig("candidate",ICE),sig("candidate",ICE)]});
  await caller.controller.invite(consent);await caller.clock.advance(0);
  assert.equal(caller.controller.current.phase,"error");assert.equal(caller.medias[0].closed,true);
  assert.deepEqual(writes(caller).filter(a=>a.action==="signal").map(a=>a.kind),["offer","candidate"]);
  await caller.clock.advance(10000);
  assert.equal(writes(caller).filter(a=>a.action==="signal").length,2);
});

test("explicit local End disposes media before one exact best-effort hangup even if acknowledgment stalls",async()=>{
  const hanging=deferred();let h;
  h=harness(action=>{
    if(action?.action==="hangup"){
      assert.equal(h.medias[0].closed,true);
      assert.equal(action.id,id);
      return hanging.promise;
    }
    return baseCaller(action);
  });
  await callerReady(h);h.medias[0].setState({phase:"connected"});
  h.controller.end(ref("caller"));
  assert.equal(h.medias[0].closed,true);
  assert.ok(h.log.indexOf("media.dispose")<h.log.indexOf("request:hangup"));
  assert.equal(h.controller.current.phase,"ending");
  h.controller.end(ref("caller"));assert.equal(writes(h).filter(a=>a.action==="hangup").length,1);
  h.lose();hanging.resolve({call:null});await settle();
  assert.equal(writes(h).filter(a=>a.action==="hangup").length,1);
  assert.equal(h.medias.length,1);
});

test("cancel pending invite without ID or pending callee accept stays local, never fabricates caller cancel",async()=>{
  const aPending=deferred();
  const a=harness(action=>aPending.promise);
  const inviting=a.controller.invite(consent);await settle();a.controller.cancel(null);
  aPending.resolve(response("caller","ringing"));await inviting;
  assert.equal(a.controller.current.phase,"ended");assert.equal(a.medias.length,0);
  assert.deepEqual(writes(a).map(a=>a.action),["invite"]);
  const bPending=deferred();
  const b=harness(action=>action===undefined?response("callee","ringing"):bPending.promise);
  b.controller.start();await b.clock.advance(0);
  const accepting=b.controller.acceptMuted(ref("callee"),consent);await settle();b.controller.cancel(ref("callee"));
  bPending.resolve(response("callee","accepted"));await accepting;
  assert.equal(b.controller.current.phase,"ended");assert.equal(b.medias.length,0);
  assert.deepEqual(writes(b).map(a=>a.action),["accept"]);
});

test("wrong mailbox identity, mode or sequence cannot open media",async()=>{
  for(const bad of [
    response("caller","accepted",[],0,{id:otherId}),
    response("caller","accepted",[],0,{mode:"video"}),
    response("caller","accepted",[evt(2,"answer",SDP)]),
  ]){
    const h=harness(action=>action?.action==="poll"?bad:baseCaller(action));
    await h.controller.invite(consent);await h.clock.advance(0);
    assert.equal(h.controller.current.phase,"error");assert.equal(h.medias.length,0);
  }
});

test("presented media admission flags prevent stale explicit microphone or playback actions",async()=>{
  const h=harness(baseCaller);await callerReady(h);
  const media=h.medias[0];media.setState({phase:"connected",playback:"ready",canEnableMic:false,canPlayAudio:false});
  h.controller.enableMicrophone(ref("caller"));h.controller.playAudio(ref("caller"));
  assert.equal(h.log.includes("media.mic"),false);assert.equal(h.log.includes("media.play"),false);
  assert.equal(h.controller.current.canEnableMicrophone,false);assert.equal(h.controller.current.canPlayAudio,false);
  media.setState({canEnableMic:true,canPlayAudio:true});
  h.controller.enableMicrophone({id:otherId,role:"caller"});h.controller.playAudio({id:otherId,role:"caller"});
  assert.equal(h.log.includes("media.mic"),false);assert.equal(h.log.includes("media.play"),false);
  h.controller.enableMicrophone(ref("caller"));h.controller.playAudio(ref("caller"));
  assert.equal(h.log.includes("media.mic"),true);assert.equal(h.log.includes("media.play"),true);
  h.lose();h.controller.playAudio(ref("caller"));
  assert.equal(h.log.filter(x=>x==="media.play").length,1);
});

test("transport uses one exact current DM and viewer header; action payload not URL; revoked scope never fetches",async()=>{
  const abort=new AbortController(),seen=[];
  const transport=directVoiceCallRequests({viewerId:11,peerId:22,orgId:33,signal:abort.signal,isCurrent:()=>true},
    async(path,opts)=>{seen.push({path,opts});return {call:null};});
  const signal=new AbortController().signal;
  await transport(undefined,signal);
  await transport({action:"hangup",id},signal);
  assert.equal(seen[0].path,"/api/dm-call?with=22&org=33");
  assert.deepEqual(seen[0].opts.headers,{"X-Cortex-Call-Viewer":"11"});
  assert.deepEqual(seen[1].opts.headers,{"X-Cortex-Call-Viewer":"11","X-Cortex-Call-Action":"1"});
  assert.deepEqual(seen[1].opts.body,{action:"hangup",id});
  abort.abort();
  assert.throws(()=>transport(undefined,signal));
  assert.equal(seen.length,2);
});
