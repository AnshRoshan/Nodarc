import { useLayoutEffect, useRef, useState } from "react";
import DirectDmCallControl from "./DirectDmCallControl";
import { directDmPanelKey, type DirectDmPanelScope } from "./directDmPanelState";
import { DirectVoiceCallController, directVoiceCallRequests } from "./directVoiceCallController";
import { createVoiceCallMedia, type VoiceMediaAdapter } from "./voiceCallMedia";
import type { VoiceCallView } from "./voiceCallPresentation";
import { encFetch } from "./crypto";

type Props={
  scope:DirectDmPanelScope|null;
  enabled:boolean;
  beforeOpen:()=>boolean;
  isParentCurrent:()=>boolean;
  onOpenChange:(open:boolean)=>void;
};
/** A selected, authorized ordinary DM owns its voice status and media.
 * Remounting for another exact pair or a hidden page never resumes a call. */
export default function SelectedDmVoiceCall({scope,enabled,...props}:Props){
  if(!scope||!enabled)return null;
  return <ScopedVoiceCall key={directDmPanelKey(scope)} scope={scope} {...props}/>;
}
function ScopedVoiceCall({scope,beforeOpen,isParentCurrent,onOpenChange}:Omit<Props,"scope"|"enabled">&{scope:DirectDmPanelScope}){
  const ref=useRef<DirectVoiceCallController|null>(null);
  const parentCurrent=useRef(isParentCurrent);parentCurrent.current=isParentCurrent;
  const audio=useRef<HTMLAudioElement>(null);
  const [view,setView]=useState<VoiceCallView>({phase:"idle"});
  const [ready,setReady]=useState(false);
  const [incarnation,setIncarnation]=useState(0);
  const supported=typeof RTCPeerConnection==="function"&&!!globalThis.crypto?.subtle&&window.isSecureContext;
  useLayoutEffect(()=>{
    if(!supported)return;
    let present=true,pageGone=false;
    let lifetime:AbortController|null=null;
    // Playback belongs to the exact remote track and audio element. A late
    // old play rejection or cleanup cannot pause a newer call's stream.
    let playing:{track:MediaStreamTrack;stream:MediaStream;element:HTMLAudioElement}|null=null;
    const stopRemote=(track:MediaStreamTrack)=>{
      if(playing?.track!==track)return;
      const owned=playing;playing=null;
      if(owned.element.srcObject===owned.stream){
        try{owned.element.pause();}catch{/* still detach */}
        try{if(owned.element.srcObject===owned.stream)owned.element.srcObject=null;}catch{/* release ownership regardless */}
      }
    };
    const adapter:VoiceMediaAdapter={
      createPeer:configuration=>new RTCPeerConnection(configuration),
      getUserMedia:constraints=>navigator.mediaDevices.getUserMedia(constraints),
      playRemote:async track=>{
        const element=audio.current;
        if(!element)throw new Error("Voice playback unavailable");
        if(playing)stopRemote(playing.track);
        const stream=new MediaStream([track]);playing={track,stream,element};
        element.srcObject=stream;
        await element.play();
      },
      stopRemote,
      now:()=>Date.now(),
      schedule:(callback,ms)=>{const id=setTimeout(callback,ms);return()=>clearTimeout(id);},
    };
    function stop(){
      const instance=ref.current,abort=lifetime;ref.current=null;lifetime=null;
      abort?.abort();instance?.dispose();
      if(playing)stopRemote(playing.track);
      if(present)setReady(false);
    }
    function start(){
      if(!present||pageGone||document.hidden||lifetime)return;
      const abort=new AbortController();lifetime=abort;
      const current=()=>present&&!pageGone&&!document.hidden&&lifetime===abort&&!abort.signal.aborted&&parentCurrent.current();
      const requestScope={viewerId:scope.viewer.id,peerId:scope.peer.id,orgId:scope.orgId,signal:abort.signal,isCurrent:current};
      const instance=new DirectVoiceCallController(requestScope,directVoiceCallRequests(requestScope,encFetch),
        (grant,mediaScope,changed)=>createVoiceCallMedia(grant,mediaScope,adapter,changed),
        next=>{if(current())setView(next);});
      ref.current=instance;setView({phase:"idle"});setIncarnation(n=>n+1);setReady(true);instance.start();
    }
    const hide=()=>{pageGone=true;stop();};
    const visibility=()=>{if(document.hidden)stop();else start();};
    const show=()=>{pageGone=false;start();};
    document.addEventListener("visibilitychange",visibility);window.addEventListener("pagehide",hide);window.addEventListener("pageshow",show);
    start();
    return()=>{present=false;stop();document.removeEventListener("visibilitychange",visibility);
      window.removeEventListener("pagehide",hide);window.removeEventListener("pageshow",show);};
  },[scope.orgId,scope.viewer.id,scope.peer.id,supported]);
  const controller=ref.current;
  return <>
    <audio ref={audio} hidden preload="none"/>
    {ready&&controller&&<DirectDmCallControl scopeKey={String(incarnation)} peerLabel={scope.peer.name||"Teammate"} enabled
      supported={supported} view={view} actions={controller.actions} beforeOpen={beforeOpen}
      onOpenChange={onOpenChange} onDismissResult={controller.clearResult}/>}
  </>;
}
