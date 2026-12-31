import { acceptedVoiceGrant, voiceBytes, voiceCandidate, voiceHostUdpCandidate, voiceSdp, voiceTransport,
  VOICE_SIGNAL_BYTES, VOICE_SIGNAL_EVENTS, type VoiceSignal, type VoiceCallGrant } from "./voiceCallSignals.ts";

export type VoiceMediaPhase = "accepted"|"negotiating"|"connected"|"ended"|"failed";
export type VoiceMicState = "off"|"requesting"|"on"|"muted"|"error";
export type VoicePlaybackState = "unavailable"|"ready"|"starting"|"playing"|"blocked";
export type VoiceMediaView = {
  phase:VoiceMediaPhase; mic:VoiceMicState; playback:VoicePlaybackState;
  transport:"unknown"|"host-udp"; canEnableMic:boolean; canPlayAudio:boolean;
  reason:"scope"|"expired"|"ended"|"connection"|"signaling"|"media"|null;
};
export type VoiceMediaScope = { signal:AbortSignal; isCurrent:()=>boolean };
export type VoiceMediaAdapter = {
  createPeer:(configuration:RTCConfiguration)=>RTCPeerConnection;
  getUserMedia:(constraints:MediaStreamConstraints)=>Promise<MediaStream>;
  playRemote:(track:MediaStreamTrack)=>Promise<void>;
  // Bind playback to that exact track; an old call must not stop a new call.
  stopRemote:(track:MediaStreamTrack)=>void;
  now:()=>number;
  schedule:(callback:()=>void,ms:number)=>()=>void;
};
const LOCAL_LIMIT_MS=60*60*1000;
function stop(track:MediaStreamTrack|null|undefined){
  if(!track)return;
  try{track.enabled=false;}catch{/* still stop */}
  try{if(track.readyState!=="ended")track.stop();}catch{/* later cleanup continues */}
}
function stopStream(stream:MediaStream|null|undefined){
  if(!stream)return;
  try{stream.getTracks().forEach(stop);}catch{/* never keep a failed stream */}
}

/** One accepted voice-only call resources/negotiation, without transport or
 * actual browser globals. Owner provides the already-admitted current DM call
 * lifetime; it must abort on lease loss, hide/page exit, logout or scope change.
 * No media API/peer until owner explicitly opens that accepted lifetime. */
export function createVoiceCallMedia(value:unknown,scope:VoiceMediaScope,adapter:VoiceMediaAdapter,
  publish:(view:VoiceMediaView)=>void=()=>{}) {
  const admitted=acceptedVoiceGrant(value);
  if(!admitted)throw new Error("Voice call not accepted");
  const grant:VoiceCallGrant=admitted;
  const deadline=Math.min(grant.expires_at*1000,adapter.now()+LOCAL_LIMIT_MS);
  let phase:VoiceMediaPhase="accepted",mic:VoiceMicState="off",playback:VoicePlaybackState="unavailable";
  let transport:VoiceMediaView["transport"]="unknown",reason:VoiceMediaView["reason"]=null;
  let closed=false,peer:RTCPeerConnection|null=null,sender:RTCRtpSender|null=null;
  let remote:MediaStreamTrack|null=null,local:MediaStreamTrack|null=null;
  let cancelTick:(()=>void)|null=null;
  let micAttempt=0,micPending=false,capture:MediaStream|null=null,playAttempt=0,playPending=false;
  let operation=false,remoteApplying=false,remoteKind:"offer"|"answer"|null=null;
  let localKind:"offer"|"answer"|null=null,localAck=false,localPreparing=false;
  let localEvents=0,remoteEvents=0,localBytes=0,remoteBytes=0;
  const localCandidates:VoiceSignal[]=[];
  const onAbort=()=>finish("ended","scope");
  function snapshot():VoiceMediaView {
    return {phase,mic,playback,transport,reason,
      canEnableMic:!closed&&!!sender&&!micPending&&(mic==="off"||mic==="muted"||mic==="error"),
      canPlayAudio:!closed&&phase==="connected"&&!!remote&&!playPending&&(playback==="ready"||playback==="blocked")};
  }
  function emit(){try{publish(snapshot());}catch{/* UI callback cannot prevent resource cleanup */}}
  function safeStopPlayback(track:MediaStreamTrack|null=remote){if(track){try{adapter.stopRemote(track);}catch{/* still close tracks/peer */}}}
  const localEnded=()=>finish("failed","media");
  const remoteEnded=()=>finish("ended","media");
  function finish(final:VoiceMediaPhase,why:VoiceMediaView["reason"]){
    if(closed)return;
    closed=true;phase=final;reason=why;micAttempt++;playAttempt++;
    try{cancelTick?.();}catch{/* still close */}cancelTick=null;
    scope.signal.removeEventListener("abort",onAbort);
    local?.removeEventListener("ended",localEnded);
    remote?.removeEventListener("ended",remoteEnded);
    if(local)stop(local);
    if(capture)stopStream(capture);
    safeStopPlayback();stop(remote);local=null;capture=null;remote=null;
    sender=null;
    if(peer){
      peer.removeEventListener("track",onTrack);
      peer.removeEventListener("icecandidate",onCandidate);
      peer.removeEventListener("connectionstatechange",onConnection);
      peer.removeEventListener("iceconnectionstatechange",onConnection);
      peer.removeEventListener("datachannel",onDataChannel);
      try{peer.getReceivers().forEach(receiver=>stop(receiver.track));}catch{/* still close the peer */}
      try{peer.close();}catch{/* other resources released regardless */}
      peer=null;
    }
    localCandidates.length=0;mic="off";playback="unavailable";transport="unknown";
    emit();
  }
  function current(){
    if(closed)return false;
    let permitted=false,now=NaN;
    try{permitted=!scope.signal.aborted&&scope.isCurrent();now=adapter.now();}catch{/* fail closed */}
    if(!permitted){finish("ended","scope");return false;}
    if(!Number.isFinite(deadline)||!Number.isFinite(now)||now>=deadline){
      finish("ended","expired");return false;
    }
    return true;
  }
  function tick(){
    cancelTick=null;
    if(current()){try{cancelTick=adapter.schedule(tick,Math.min(1000,Math.max(1,deadline-adapter.now())));}catch{finish("failed","connection");}}
  }
  function stopAudio(){
    if(closed)return;
    playAttempt++;
    safeStopPlayback();
    playback=remote?"ready":"unavailable";
    emit();
  }
  function onDataChannel(event:RTCDataChannelEvent){
    try{event.channel.close();}catch{/* never accept data channels */}
    finish("failed","signaling");
  }
  function onTrack(event:RTCTrackEvent){
    const track=event.track;
    if(!current()||!(remoteApplying||remoteKind)||track.kind!=="audio"||track.readyState!=="live"||
      (remote!==null&&remote!==track)){
      stop(track);
      if(!closed)finish("failed","media");
      return;
    }
    if(remote===track)return;
    remote=track;remote.addEventListener("ended",remoteEnded);
    // Receiving a track never calls playRemote. A later explicit gesture does.
    playback=phase==="connected"?"ready":"unavailable";emit();
  }
  function budget(side:"local"|"remote",text:string){
    const count=side==="local"?++localEvents:++remoteEvents;
    const bytes=side==="local"?(localBytes+=voiceBytes(text)):(remoteBytes+=voiceBytes(text));
    if(count>VOICE_SIGNAL_EVENTS||bytes>VOICE_SIGNAL_BYTES){
      finish("failed","signaling");return false;
    }
    return true;
  }
  function onCandidate(event:RTCPeerConnectionIceEvent){
    if(!current()||!event.candidate)return;
    // Browsers may gather host TCP too. Our explicitly accepted policy sends
    // only host UDP candidates; no ICE restarts, STUN or TURN configuration.
    const c=event.candidate;
    if(!voiceHostUdpCandidate(c.candidate))return;
    if(!localPreparing&&!localKind){finish("failed","signaling");return;}
    const payload=JSON.stringify({candidate:c.candidate,sdpMid:c.sdpMid??null,
      sdpMLineIndex:c.sdpMLineIndex??null,usernameFragment:c.usernameFragment??null});
    if(!voiceCandidate(payload)||!budget("local",payload)){if(!closed)finish("failed","signaling");return;}
    localCandidates.push({kind:"candidate",payload});
  }
  async function checkTransport(){
    const p=peer;
    if(!current()||!p||phase!=="connected")return;
    try {
      const report=await p.getStats();
      if(!current()||peer!==p||phase!=="connected")return;
      const actual=voiceTransport(report);
      if(actual==="unsupported"){finish("failed","connection");return;}
      transport=actual;emit();
    }catch{
      // Diagnostics unavailable does not invent an observed UDP route.
      if(current()){transport="unknown";emit();}
    }
  }
  function onConnection(){
    if(!current()||!peer)return;
    if(["failed","closed","disconnected"].includes(peer.connectionState)||
        ["failed","closed","disconnected"].includes(peer.iceConnectionState)){
      // First slice does not automatically restart or re-negotiate ICE.
      finish("failed","connection");return;
    }
    if(peer.connectionState==="connected"&&localKind&&localAck&&remoteKind&&phase!=="connected"){
      phase="connected";if(remote&&playback==="unavailable")playback="ready";
      emit();void checkTransport();
    }
  }
  function open(){
    if(!current()||phase!=="accepted"||peer)return false;
    try {
      const opened=adapter.createPeer({iceServers:[],iceTransportPolicy:"all"});
      if(!current()){try{opened.close();}catch{/* fail closed */}return false;}
      peer=opened;
      peer.addEventListener("track",onTrack);
      peer.addEventListener("icecandidate",onCandidate);
      peer.addEventListener("connectionstatechange",onConnection);
      peer.addEventListener("iceconnectionstatechange",onConnection);
      peer.addEventListener("datachannel",onDataChannel);
      // W3C: a callee-created disassociated addTransceiver is not associated
      // with the remote offer. Only the caller creates it; the callee uses
      // the sole matching remote-offer transceiver before creating its answer.
      if(grant.role==="caller")sender=peer.addTransceiver("audio",{direction:"sendrecv"}).sender;
      if(!current())return false;
      phase="negotiating";emit();return true;
    }catch{finish("failed","connection");return false;}
  }
  async function setLocal(p:RTCPeerConnection,description:RTCSessionDescriptionInit,kind:"offer"|"answer"){
    if(!current()||peer!==p||description.type!==kind||!voiceSdp(description.sdp)||!budget("local",description.sdp)){
      if(!closed)finish("failed","signaling");return null;
    }
    localPreparing=true;
    try{
      await p.setLocalDescription(description);
      if(!current()||peer!==p)return null;
      localKind=kind;
      // The validated generated SDP is the description we just applied.
      // Trickle candidates are never spliced into or stripped from it.
      return {kind,payload:description.sdp} satisfies VoiceSignal;
    }finally{localPreparing=false;}
  }
  function singleAudioTransceiver(p:RTCPeerConnection){
    const all=p.getTransceivers();
    const only=all.length===1?all[0]:null;
    if(!only||only.receiver.track.kind!=="audio"||(remote!==null&&only.receiver.track!==remote))
      throw new Error("Unexpected voice transceiver");
    return only;
  }
  async function makeOffer():Promise<VoiceSignal|null>{
    const p=peer;
    if(!current()||!p||grant.role!=="caller"||phase!=="negotiating"||operation||localKind||remoteKind)return null;
    operation=true;
    try{
      const offer=await p.createOffer();
      return await setLocal(p,offer,"offer");
    }catch{if(current())finish("failed","signaling");return null;}
    finally{operation=false;}
  }
  async function receiveOffer(payload:string):Promise<VoiceSignal|null>{
    const p=peer;
    if(!current())return null;
    if(!p||grant.role!=="callee"||operation||remoteKind||localKind||
       !voiceSdp(payload)||!budget("remote",payload)){
      if(!closed)finish("failed","signaling");return null;
    }
    operation=true;remoteApplying=true;
    try{
      await p.setRemoteDescription({type:"offer",sdp:payload});
      remoteApplying=false;
      if(!current()||peer!==p)return null;
      const transceiver=singleAudioTransceiver(p);
      // No local track exists until the user's explicit microphone gesture.
      transceiver.direction="sendrecv";sender=transceiver.sender;remoteKind="offer";emit();
      if(!current()||peer!==p)return null;
      const answer=await p.createAnswer();
      return await setLocal(p,answer,"answer");
    }catch{if(current())finish("failed","signaling");return null;}
    finally{remoteApplying=false;operation=false;}
  }
  async function receiveAnswer(payload:string):Promise<boolean>{
    const p=peer;
    if(!current())return false;
    if(!p||grant.role!=="caller"||operation||remoteKind||localKind!=="offer"||!localAck||
      !voiceSdp(payload)||!budget("remote",payload)){
      if(!closed)finish("failed","signaling");return false;
    }
    operation=true;remoteApplying=true;
    try{
      await p.setRemoteDescription({type:"answer",sdp:payload});
      remoteApplying=false;
      if(!current()||peer!==p)return false;
      if(singleAudioTransceiver(p).sender!==sender)throw new Error("Unexpected voice sender");
      remoteKind="answer";onConnection();return current();
    }catch{if(current())finish("failed","signaling");return false;}
    finally{remoteApplying=false;operation=false;}
  }
  function acknowledgeDescription(kind:"offer"|"answer"){
    if(!current()||!localKind||kind!==localKind||localAck||operation)return false;
    localAck=true;onConnection();return current();
  }
  // Each candidate is handed over at most once. The owner must close this
  // lifetime on an uncertain/rejected signaling ACK; never retry a batch.
  function takeCandidates():VoiceSignal[]{
    if(!current()||!localAck)return [];
    return localCandidates.splice(0,localCandidates.length);
  }
  async function receiveCandidate(payload:string){
    const p=peer;
    if(!current())return false;
    const candidate=voiceCandidate(payload);
    if(!p||!remoteKind||!localAck||operation||!candidate||!budget("remote",payload)){
      if(!closed)finish("failed","signaling");return false;
    }
    operation=true;
    try{
      await p.addIceCandidate(candidate);
      return current()&&peer===p;
    }catch{if(current())finish("failed","signaling");return false;}
    finally{operation=false;}
  }
  async function enableMic(){
    const s=sender;
    if(!current()||!s||micPending)return false;
    if(local?.readyState==="live"){
      local.enabled=true;mic="on";emit();return true;
    }
    const attempt=++micAttempt;
    micPending=true;mic="requesting";emit();
    let stream:MediaStream|null=null;
    let track:MediaStreamTrack|null=null;
    try {
      if(!current()||attempt!==micAttempt||sender!==s)return false;
      stream=await adapter.getUserMedia({audio:true,video:false});
      if(!current()||attempt!==micAttempt||sender!==s){stopStream(stream);return false;}
      capture=stream;
      const tracks=stream.getTracks();
      if(tracks.length!==1||tracks[0].kind!=="audio"||tracks[0].readyState!=="live")
        throw new Error("Unexpected microphone stream");
      track=tracks[0];track.enabled=false;
      await s.replaceTrack(track);
      if(!current()||attempt!==micAttempt||sender!==s){stopStream(stream);return false;}
      local=track;capture=null;
      local.addEventListener("ended",localEnded);
      // Enable only after the replacement and authority checks both succeed.
      if(local.readyState!=="live")throw new Error("Microphone unavailable");
      local.enabled=true;mic="on";emit();return true;
    }catch{
      stopStream(stream);
      if(local===track&&local){local.removeEventListener("ended",localEnded);local=null;}
      if(current()&&attempt===micAttempt){mic="error";emit();}
      return false;
    }finally{
      if(capture===stream)capture=null;
      micPending=false;
      if(!closed)emit();
    }
  }
  function setMuted(muted:boolean){
    if(!current())return false;
    if(local?.readyState==="live"){
      local.enabled=!muted;mic=muted?"muted":"on";emit();return true;
    }
    if(muted&&micPending){
      micAttempt++;stopStream(capture);capture=null;mic="off";emit();return true;
    }
    return false;
  }
  async function playAudio(){
    const track=remote;
    if(!current()||phase!=="connected"||!track||track.readyState!=="live"||playPending)return false;
    if(playback==="playing")return true;
    const attempt=++playAttempt;playPending=true;playback="starting";emit();
    try{
      if(!current()||attempt!==playAttempt||remote!==track)return false;
      await adapter.playRemote(track);
      if(!current()||attempt!==playAttempt||remote!==track){safeStopPlayback(track);return false;}
      playback="playing";emit();return true;
    }catch{
      safeStopPlayback(track);
      if(current()&&attempt===playAttempt){playback="blocked";emit();}
      return false;
    }finally{playPending=false;if(!closed)emit();}
  }

  scope.signal.addEventListener("abort",onAbort,{once:true});
  if(current())tick();
  return {snapshot,open,makeOffer,receiveOffer,receiveAnswer,acknowledgeDescription,takeCandidates,receiveCandidate,
    enableMic,setMuted,playAudio,stopAudio,checkTransport,end:()=>finish("ended","ended"),dispose:()=>finish("ended","scope")};
}

/** Explicit no-background first slice; cached-page restore never restarts a call. */
export function bindVoiceMediaExit(doc:EventTarget&{readonly hidden:boolean},page:EventTarget,close:()=>void){
  const hide=()=>{if(doc.hidden)close();};
  doc.addEventListener("visibilitychange",hide);
  page.addEventListener("pagehide",close);
  hide();
  return ()=>{doc.removeEventListener("visibilitychange",hide);page.removeEventListener("pagehide",close);};
}
