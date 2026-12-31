import test from "node:test";
import assert from "node:assert/strict";
import {createVoiceCallMedia,bindVoiceMediaExit} from "../src/voiceCallMedia.ts";
import {acceptedVoiceGrant,voiceCandidate,voiceSdp,voiceHostUdpCandidate,voiceTransport} from "../src/voiceCallSignals.ts";

const fingerprint=Array(32).fill("AB").join(":");
const SDP=`v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=fingerprint:sha-256 ${fingerprint}\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=sendrecv\r\na=rtcp-mux\r\n`;
const HOST="candidate:1 1 udp 2122260223 192.0.2.1 5000 typ host";
const CANDIDATE=JSON.stringify({candidate:HOST,sdpMid:"0",sdpMLineIndex:0,usernameFragment:"fixture"});
const grant=(role="caller")=>({id:"a".repeat(64),role,state:"accepted",mode:"voice",expires_at:1060});
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject};};
const flush=()=>new Promise(resolve=>setImmediate(resolve));
class Track extends EventTarget {
  constructor(kind="audio"){super();this.kind=kind;this.enabled=true;this.readyState="live";this.stops=0;}
  stop(){this.stops++;this.readyState="ended";}
}
const stream=tracks=>({getTracks:()=>tracks});
const stats=(protocol="udp",type="host")=>new Map([
  ["t",{type:"transport",selectedCandidatePairId:"p"}],
  ["p",{type:"candidate-pair",state:"succeeded",localCandidateId:"l",remoteCandidateId:"r"}],
  ["l",{type:"local-candidate",candidateType:type,protocol}],
  ["r",{type:"remote-candidate",candidateType:"host",protocol:"udp"}],
]);
class Peer extends EventTarget{
  constructor(){
    super();this.transceivers=[];this.connectionState="new";this.iceConnectionState="new";
    this.closes=0;this.local=[];this.remote=[];this.candidates=[];this.replacements=[];this.report=stats();
  }
  emit(name,fields={}){this.dispatchEvent(Object.assign(new Event(name),fields));}
  addTransceiver(kind,opts){
    assert.equal(kind,"audio");assert.equal(opts.direction,"sendrecv");
    const receiver={track:new Track()};
    const sender={track:null,replaceTrack:async track=>{
      this.replacements.push([track,track?.enabled]);
      if(this.replacePending)await this.replacePending.promise;
      sender.track=track;
    }};
    const tx={direction:opts.direction,sender,receiver};
    this.transceivers.push(tx);return tx;
  }
  getTransceivers(){return this.transceivers;}
  getReceivers(){return this.transceivers.map(t=>t.receiver);}
  async createOffer(){return this.offerPending?this.offerPending.promise:{type:"offer",sdp:SDP};}
  async createAnswer(){
    assert.equal(this.transceivers.length,1);
    assert.equal(this.transceivers[0].direction,"sendrecv");
    return {type:"answer",sdp:SDP};
  }
  async setLocalDescription(description){this.local.push(description);}
  async setRemoteDescription(description){
    this.remote.push(description);
    if(description.type==="offer"){
      // Real browser creates the callee transceiver on remote SDP.
      assert.equal(this.transceivers.length,0);
      const t=this.addTransceiver("audio",{direction:"sendrecv"});t.direction="recvonly";
    }
    this.emit("track",{track:this.transceivers[0].receiver.track});
  }
  async addIceCandidate(c){this.candidates.push(c);}
  async getStats(){return this.report;}
  candidate(candidate=HOST){this.emit("icecandidate",{candidate:{candidate,sdpMid:"0",sdpMLineIndex:0,usernameFragment:"fixture"}});}
  connect(){this.connectionState="connected";this.iceConnectionState="connected";this.emit("connectionstatechange");}
  close(){this.closes++;this.connectionState="closed";this.iceConnectionState="closed";}
}
function fixture({role="caller",onCreate,active=true,admitted=grant(role),onView}={}){
  let current=active,now=1_000_000;
  const controller=new AbortController(),peers=[],configurations=[],captures=[],plays=[],pauses=[],views=[],timers=[];
  const behavior={};
  const adapter={
    createPeer:config=>{
      configurations.push(config);const p=new Peer();peers.push(p);
      onCreate?.(controller);return p;
    },
    getUserMedia:async constraints=>{
      captures.push(constraints);
      return behavior.capture?behavior.capture.promise:stream([new Track()]);
    },
    playRemote:async track=>{plays.push(track);if(behavior.play)await behavior.play.promise;},
    stopRemote:track=>pauses.push(track),
    now:()=>now,
    schedule:(cb,ms)=>{const t={cb,time:now+ms,cancelled:false};timers.push(t);return()=>{t.cancelled=true;};},
  };
  const media=createVoiceCallMedia(admitted,{signal:controller.signal,isCurrent:()=>current},adapter,v=>{views.push(v);onView?.(v,controller);});
  function advance(ms){now+=ms;for(const t of [...timers])if(!t.cancelled&&t.time<=now){t.cancelled=true;t.cb();}}
  return {media,controller,peers,configurations,captures,plays,pauses,views,behavior,advance,lose:()=>{current=false;},peer:()=>peers[0]};
}
async function callerReady(f){
  assert.equal(f.media.open(),true);
  assert.deepEqual(await f.media.makeOffer(),{kind:"offer",payload:SDP});
  assert.equal(f.media.acknowledgeDescription("offer"),true);
  assert.equal(await f.media.receiveAnswer(SDP),true);
  f.peer().connect();
  await f.media.checkTransport();
  assert.equal(f.media.snapshot().phase,"connected");
}

test("accepted voice grant and SDP/candidate bounds are narrow and media-specific",()=>{
  assert.ok(acceptedVoiceGrant(grant()));assert.equal(acceptedVoiceGrant({...grant(),state:"offered"}),null);
  assert.equal(acceptedVoiceGrant({...grant(),mode:"video"}),null);
  assert.equal(acceptedVoiceGrant({...grant(),id:"bad"}),null);
  assert.equal(voiceSdp(SDP),true);
  assert.equal(voiceSdp(SDP.replace("sha-256","SHA-256")),true);
  assert.equal(voiceSdp(SDP.replace("a=sendrecv\r\n","")),true);
  for(const invalid of [
    SDP.replace("m=audio","m=video"),SDP.replace("m=audio","m=application"),SDP.replace("audio 9","audio 0"),
    SDP.replace("UDP/TLS/RTP/SAVPF","RTP/AVP"),SDP.replace("a=rtcp-mux\r\n",""),SDP.replace(fingerprint,"AB"),
    SDP.replace("sendrecv","recvonly"),SDP+"m=video 9 UDP/TLS/RTP/SAVPF 111\r\n",
    SDP+"a="+HOST.replace("typ host","typ relay")+"\r\n",SDP+"a="+HOST.replace("1 udp","1 tcp")+"\r\n",
    SDP+"a="+HOST.replace("1 udp","2 udp")+"\r\n",SDP+"a=".repeat(9000)
  ])assert.equal(voiceSdp(invalid),false);
  assert.ok(voiceHostUdpCandidate(HOST));assert.ok(voiceSdp(SDP+"a="+HOST+"\r\n"));
  assert.equal(voiceCandidate(CANDIDATE).candidate,HOST);
  for(const v of [
    {...JSON.parse(CANDIDATE),sdpMLineIndex:1},
    {...JSON.parse(CANDIDATE),sdpMid:null,sdpMLineIndex:null},
    {...JSON.parse(CANDIDATE),foreign:true},
    {...JSON.parse(CANDIDATE),candidate:HOST.replace("typ host","typ srflx")},
    {...JSON.parse(CANDIDATE),candidate:HOST.replace("1 udp","1 tcp")},
    {...JSON.parse(CANDIDATE),usernameFragment:"A".repeat(257)}
  ])assert.equal(voiceCandidate(JSON.stringify(v)),null);
  assert.equal(voiceTransport(stats()),"host-udp");
  assert.equal(voiceTransport(stats("tcp")),"unsupported");
  assert.equal(voiceTransport(stats("udp","relay")),"unsupported");
  assert.equal(voiceTransport(new Map()),"unknown");
});

test("no peer or media before accepted explicit open, caller offer ACK fences host UDP trickle",async()=>{
  assert.throws(()=>fixture({admitted:{...grant(),state:"offered"}}));
  const f=fixture();
  assert.equal(f.peers.length,0);assert.equal(await f.media.enableMic(),false);assert.equal(await f.media.playAudio(),false);
  assert.deepEqual(f.captures,[]);assert.deepEqual(f.plays,[]);
  assert.equal(f.media.open(),true);assert.equal(f.peers.length,1);assert.equal(f.media.open(),false);
  assert.deepEqual(f.configurations,[{iceServers:[],iceTransportPolicy:"all"}]);
  assert.equal(f.peer().transceivers.length,1);
  assert.equal(f.peer().transceivers[0].sender.track,null);
  assert.deepEqual(await f.media.makeOffer(),{kind:"offer",payload:SDP});
  f.peer().candidate();f.peer().candidate(HOST.replace("1 udp","1 tcp"));f.peer().candidate(HOST.replace("typ host","typ relay"));
  assert.deepEqual(f.media.takeCandidates(),[]);
  assert.equal(f.media.acknowledgeDescription("offer"),true);assert.deepEqual(f.media.takeCandidates(),[{kind:"candidate",payload:CANDIDATE}]);
  assert.deepEqual(f.media.takeCandidates(),[]);
  assert.equal(await f.media.receiveAnswer(SDP),true);
  assert.equal(await f.media.receiveCandidate(CANDIDATE),true);
  assert.equal(f.media.snapshot().phase,"negotiating");
  f.peer().connect();await f.media.checkTransport();
  assert.equal(f.media.snapshot().phase,"connected");assert.equal(f.media.snapshot().transport,"host-udp");
  assert.equal(f.captures.length,0);assert.equal(f.plays.length,0);
  assert.equal(await f.media.enableMic(),true);
  assert.deepEqual(f.captures,[{audio:true,video:false}]);
  const local=f.peer().transceivers[0].sender.track;
  assert.equal(f.peer().replacements[0][1],false);assert.equal(local.enabled,true);
  assert.equal(f.media.setMuted(true),true);assert.equal(local.enabled,false);
  assert.equal(f.media.setMuted(false),true);assert.equal(local.enabled,true);
  assert.equal(f.captures.length,1);
  assert.equal(f.media.snapshot().playback,"ready");assert.equal(await f.media.playAudio(),true);
  const remote=f.peer().transceivers[0].receiver.track;
  assert.deepEqual(f.plays,[remote]);f.media.stopAudio();assert.deepEqual(f.pauses,[remote]);
  f.media.end();assert.equal(local.readyState,"ended");assert.equal(remote.readyState,"ended");assert.equal(f.peer().closes,1);
  f.media.dispose();assert.equal(f.peer().closes,1);
});

test("callee associates only its remote-offer transceiver and remains muted until an explicit gesture",async()=>{
  const f=fixture({role:"callee"});assert.equal(f.media.open(),true);
  assert.equal(f.peer().transceivers.length,0);assert.equal(await f.media.makeOffer(),null);
  assert.equal(await f.media.enableMic(),false);
  assert.deepEqual(await f.media.receiveOffer(SDP),{kind:"answer",payload:SDP});
  assert.equal(f.peer().transceivers.length,1);assert.equal(f.peer().transceivers[0].direction,"sendrecv");
  assert.equal(f.peer().transceivers[0].sender.track,null);
  f.peer().candidate();assert.deepEqual(f.media.takeCandidates(),[]);
  assert.equal(f.media.acknowledgeDescription("answer"),true);
  assert.equal(f.media.takeCandidates().length,1);
  assert.equal(await f.media.receiveCandidate(CANDIDATE),true);
  f.peer().connect();await f.media.checkTransport();
  assert.equal(f.media.snapshot().phase,"connected");assert.deepEqual(f.captures,[]);assert.deepEqual(f.plays,[]);
  f.media.end();
});

test("late microphone permission or pending replacement can never enable a closed call",async()=>{
  const f=fixture();await callerReady(f);
  const pending=deferred();f.behavior.capture=pending;
  const request=f.media.enableMic();assert.equal(f.media.snapshot().mic,"requesting");
  f.controller.abort();const track=new Track();pending.resolve(stream([track]));
  assert.equal(await request,false);assert.equal(track.readyState,"ended");assert.equal(track.enabled,false);
  assert.equal(f.peer().closes,1);assert.equal(f.media.snapshot().phase,"ended");

  const replacement=fixture();await callerReady(replacement);
  replacement.peer().replacePending=deferred();
  const changing=replacement.media.enableMic();await flush();
  const local=replacement.peer().replacements[0][0];assert.equal(local.enabled,false);
  replacement.lose();replacement.advance(1000);
  assert.equal(local.readyState,"ended");
  replacement.peer().replacePending.resolve();
  assert.equal(await changing,false);assert.equal(local.enabled,false);assert.equal(replacement.peer().closes,1);
});

test("mute during a pending permission request cancels the intent, never automatically retries",async()=>{
  const f=fixture();await callerReady(f);
  const pending=deferred();f.behavior.capture=pending;
  const request=f.media.enableMic();
  assert.equal(f.media.setMuted(true),true);assert.equal(f.media.snapshot().canEnableMic,false);
  assert.equal(await f.media.enableMic(),false);
  const late=new Track();pending.resolve(stream([late]));
  assert.equal(await request,false);assert.equal(late.readyState,"ended");assert.equal(f.captures.length,1);
  delete f.behavior.capture;
  assert.equal(await f.media.enableMic(),true);assert.equal(f.captures.length,2);f.media.end();
});

test("denied/invalid microphone stream is not attached and an explicit new gesture is needed",async()=>{
  const f=fixture();await callerReady(f);
  const permission=deferred();f.behavior.capture=permission;
  const denied=f.media.enableMic();permission.reject(new Error("permission denied"));
  assert.equal(await denied,false);assert.equal(f.media.snapshot().mic,"error");assert.equal(f.peer().replacements.length,0);
  const invalid=deferred();f.behavior.capture=invalid;const next=f.media.enableMic();
  const video=new Track("video"),audio=new Track();invalid.resolve(stream([video,audio]));
  assert.equal(await next,false);assert.equal(video.readyState,"ended");assert.equal(audio.readyState,"ended");
  assert.equal(f.peer().replacements.length,0);f.media.end();
});

test("remote playback is explicit, blocked errors do not retry, late playback release is exact-track scoped",async()=>{
  const f=fixture();await callerReady(f);
  const blocked=deferred();f.behavior.play=blocked;
  const denied=f.media.playAudio();blocked.reject(new Error("autoplay blocked"));
  assert.equal(await denied,false);assert.equal(f.media.snapshot().playback,"blocked");assert.equal(f.plays.length,1);
  const pending=deferred();f.behavior.play=pending;
  const playing=f.media.playAudio();assert.equal(f.media.snapshot().playback,"starting");
  f.media.stopAudio();assert.equal(f.media.snapshot().canPlayAudio,false);assert.equal(await f.media.playAudio(),false);
  const remote=f.peer().transceivers[0].receiver.track;
  f.media.end();pending.resolve();assert.equal(await playing,false);
  assert.ok(f.pauses.length>=3);assert.ok(f.pauses.every(track=>track===remote));
  assert.equal(remote.readyState,"ended");assert.equal(f.plays.length,2);
});

test("no implicit restart: expiry, hidden/pagehide, disconnect, UDP policy failure and unexpected media close resources",async()=>{
  const expiring=fixture();await callerReady(expiring);await expiring.media.enableMic();
  const mic=expiring.peer().transceivers[0].sender.track;
  expiring.advance(60_000);assert.equal(expiring.media.snapshot().reason,"expired");
  assert.equal(mic.readyState,"ended");assert.equal(expiring.peer().closes,1);assert.equal(expiring.media.open(),false);

  for(const type of ["disconnect","wrong route","extra video","data"]){
    const f=fixture();await callerReady(f);
    if(type==="disconnect"){f.peer().connectionState="disconnected";f.peer().emit("connectionstatechange");}
    if(type==="wrong route"){f.peer().report=stats("tcp");await f.media.checkTransport();}
    if(type==="extra video"){const extra=new Track("video");f.peer().emit("track",{track:extra});assert.equal(extra.readyState,"ended");}
    if(type==="data"){let closes=0;f.peer().emit("datachannel",{channel:{close:()=>closes++}});assert.equal(closes,1);}
    assert.equal(f.media.snapshot().phase,"failed");assert.equal(f.peer().closes,1);
  }
  const f=fixture();await callerReady(f);
  const doc=new EventTarget();doc.hidden=true;const page=new EventTarget();
  const unbind=bindVoiceMediaExit(doc,page,()=>f.media.dispose());
  assert.equal(f.peer().closes,1);doc.hidden=false;doc.dispatchEvent(new Event("visibilitychange"));page.dispatchEvent(new Event("pagehide"));
  assert.equal(f.peer().closes,1);unbind();assert.equal(f.media.open(),false);
});

test("scope exit during peer construction or a pending description releases resources without stale signaling",async()=>{
  const opening=fixture({onCreate:controller=>controller.abort()});
  assert.equal(opening.media.open(),false);assert.equal(opening.peer().closes,1);assert.equal(opening.captures.length,0);
  const f=fixture();assert.equal(f.media.open(),true);
  f.peer().offerPending=deferred();
  const offer=f.media.makeOffer();f.controller.abort();
  f.peer().offerPending.resolve({type:"offer",sdp:SDP});
  assert.equal(await offer,null);assert.equal(f.peer().local.length,0);assert.equal(f.peer().closes,1);
});

test("unexpected remote signaling and over-budget local trickle fail closed",async()=>{
  const premature=fixture();premature.media.open();
  assert.equal(await premature.media.receiveAnswer(SDP),false);assert.equal(premature.media.snapshot().phase,"failed");
  const f=fixture();f.media.open();await f.media.makeOffer();
  for(let i=0;i<64;i++)f.peer().candidate();
  assert.equal(f.media.snapshot().phase,"failed");assert.deepEqual(f.media.takeCandidates(),[]);
  assert.equal(f.peer().closes,1);
});

test("a scope change while publishing the mic gesture never even asks for permission",async()=>{
  const f=fixture({onView:(view,controller)=>{if(view.mic==="requesting")controller.abort();}});
  await callerReady(f);
  assert.equal(await f.media.enableMic(),false);
  assert.deepEqual(f.captures,[]);
  assert.equal(f.peer().closes,1);
});

test("pagehide while a visible call has pending capture aborts only that lifetime",async()=>{
  const f=fixture();await callerReady(f);
  const pending=deferred();f.behavior.capture=pending;
  const doc=new EventTarget();doc.hidden=false;const page=new EventTarget();
  const unbind=bindVoiceMediaExit(doc,page,()=>f.media.dispose());
  const attempt=f.media.enableMic();page.dispatchEvent(new Event("pagehide"));
  const late=new Track();pending.resolve(stream([late]));
  assert.equal(await attempt,false);assert.equal(late.stops,1);
  assert.equal(f.peer().closes,1);assert.equal(f.media.snapshot().phase,"ended");
  unbind();assert.equal(f.media.open(),false);
});
