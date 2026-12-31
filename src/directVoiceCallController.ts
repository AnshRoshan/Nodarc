import { voiceBytes, voiceCandidate, voiceSdp, VOICE_SIGNAL_BYTES, VOICE_SIGNAL_EVENTS,
  type VoiceCallGrant, type VoiceSignal } from "./voiceCallSignals.ts";
import type { createVoiceCallMedia, VoiceMediaScope, VoiceMediaView } from "./voiceCallMedia.ts";
import { VOICE_CALL_REVIEW_CONSENT, presentedCall, type PresentedVoiceCall, type VoiceCallActions,
  type VoiceCallConsent, type VoiceCallView } from "./voiceCallPresentation.ts";

type Scope = { viewerId:number; peerId:number; orgId:number; signal:AbortSignal; isCurrent:()=>boolean };
export type DirectVoiceAction =
  | {action:"invite";consent:VoiceCallConsent}
  | {action:"accept";id:string;consent:VoiceCallConsent}
  | {action:"decline"|"cancel"|"hangup";id:string}
  | {action:"poll";id:string;cursor:number}
  | ({action:"signal";id:string}&VoiceSignal);
type Request = (action:DirectVoiceAction|undefined,signal:AbortSignal)=>Promise<unknown>;
type EncFetch = (path:string,opts:{method:string;headers:Record<string,string>;body?:unknown;signal:AbortSignal})=>Promise<unknown>;
type Media = ReturnType<typeof createVoiceCallMedia>;
type Factory = (grant:VoiceCallGrant,scope:VoiceMediaScope,changed:(view:VoiceMediaView)=>void)=>Media;
type Clock = {wall:()=>number;mono:()=>number;schedule:(fn:()=>void,ms:number)=>()=>void};
type Descriptor = Omit<VoiceCallGrant,"state"> & {state:"ringing"|"accepted"};
type CallStatus = {call:Descriptor|null;events:(VoiceSignal&{seq:number})[];cursor:number};

const positive=(n:unknown):n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>0;
const record=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const same=(a:PresentedVoiceCall|null,b:PresentedVoiceCall|null)=>!!a&&!!b&&a.id===b.id&&a.role===b.role;
const LEASE_MS=5000, REQUEST_MS=2500;
export const browserVoiceClock:Clock={
  wall:()=>Date.now(),mono:()=>performance.now(),
  schedule:(fn,ms)=>{const id=setTimeout(fn,ms);return ()=>clearTimeout(id);},
};

/** Only the current authenticated DM pair appears in the URL. Never attach
 * call IDs, SDP, candidate metadata or consent to URLs or logs. */
export function directVoiceCallRequests(scope:Scope,fetch:EncFetch):Request{
  if(![scope.viewerId,scope.peerId,scope.orgId].every(positive)||scope.viewerId===scope.peerId)
    throw new Error("Invalid voice call scope");
  const path=`/api/dm-call?with=${scope.peerId}&org=${scope.orgId}`,viewer=String(scope.viewerId);
  return (action,signal)=>{
    if(signal.aborted||scope.signal.aborted||!scope.isCurrent())throw new Error("Voice call scope ended");
    return action?fetch(path,{method:"POST",headers:{"X-Cortex-Call-Viewer":viewer,"X-Cortex-Call-Action":"1"},body:action,signal})
      :fetch(path,{method:"GET",headers:{"X-Cortex-Call-Viewer":viewer},signal});
  };
}
function status(value:unknown,cursor:number,poll:boolean):CallStatus{
  if(!record(value)||!("call" in value))throw new Error("Invalid call status");
  if(value.call===null)return {call:null,events:[],cursor};
  const v=value.call;
  if(!record(v)||typeof v.id!=="string"||!/^[a-f0-9]{64}$/.test(v.id)||
    (v.role!=="caller"&&v.role!=="callee")||(v.state!=="ringing"&&v.state!=="accepted")||v.mode!=="voice"||
    !positive(v.expires_at)||v.expires_at>Math.floor(Number.MAX_SAFE_INTEGER/1000)||
    !Array.isArray(v.events)||v.events.length>VOICE_SIGNAL_EVENTS||v.next_cursor!==cursor+v.events.length||
    cursor+v.events.length>VOICE_SIGNAL_EVENTS||(!poll&&(cursor!==0||v.events.length!==0))||
    (poll&&v.state!=="accepted"))throw new Error("Invalid call status");
  let bytes=0;
  const events=v.events.map((raw,index):VoiceSignal&{seq:number}=>{
    if(!record(raw)||raw.seq!==cursor+index+1||
      (raw.kind!=="offer"&&raw.kind!=="answer"&&raw.kind!=="candidate")||typeof raw.payload!=="string"||
      (raw.kind==="candidate"?!voiceCandidate(raw.payload):!voiceSdp(raw.payload)))
      throw new Error("Invalid call signal");
    bytes+=voiceBytes(raw.payload);
    if(bytes>VOICE_SIGNAL_BYTES)throw new Error("Call mailbox too large");
    return {seq:raw.seq,kind:raw.kind,payload:raw.payload};
  });
  return {call:{id:v.id,role:v.role,state:v.state,mode:"voice",expires_at:v.expires_at},events,cursor:v.next_cursor as number};
}

/** One visible DM controller. A passive descriptor is never a local grant.
 * Positive local invite/accept receipt and current accepted poll are required
 * before media creation. Uncertainty, timeout and authority loss close locally. */
export class DirectVoiceCallController {
  private view:VoiceCallView={phase:"idle"};
  private disposed=false;
  private epoch=0;
  private busy=false;
  private pending:AbortController|null=null;
  private timer:(()=>void)|null=null;
  private watchdog:(()=>void)|null=null;
  private own:Descriptor|null=null;
  private media:Media|null=null;
  private mediaAbort:AbortController|null=null;
  private leaseAt:number|null=null;
  private cursor=0;
  private lastPollExpiry:number|null=null;
  private scope:Scope;
  private request:Request;
  private factory:Factory;
  private changed:(view:VoiceCallView)=>void;
  private clock:Clock;
  constructor(scope:Scope,request:Request,factory:Factory,
    changed:(view:VoiceCallView)=>void,clock:Clock=browserVoiceClock){
    this.scope=scope;this.request=request;this.factory=factory;this.changed=changed;this.clock=clock;
    scope.signal.addEventListener("abort",this.dispose,{once:true});
  }
  get current():VoiceCallView{return "call" in this.view?{...this.view,call:{...this.view.call}}:{...this.view};}
  private scoped(){
    try{return !this.disposed&&!this.scope.signal.aborted&&this.scope.isCurrent();}catch{return false;}
  }
  private currentEpoch(epoch:number){return this.scoped()&&this.epoch===epoch;}
  private liveLease(epoch:number){
    return this.currentEpoch(epoch)&&this.leaseAt!==null&&this.clock.mono()-this.leaseAt>=0&&
      this.clock.mono()-this.leaseAt<LEASE_MS&&this.lastPollExpiry!==null&&this.clock.wall()<this.lastPollExpiry*1000;
  }
  private publish(view:VoiceCallView){
    this.view="call" in view?{...view,call:{...view.call}}:{...view};
    if(this.scoped())try{this.changed(this.current);}catch{/* observer cannot extend authority */}
  }
  start(){if(this.scoped()&&!this.timer&&!this.busy)this.schedule(0);}
  private schedule(ms:number){
    this.timer?.();this.timer=null;
    if(!this.scoped()||this.view.phase==="ended"||this.view.phase==="error"||this.view.phase==="ending")return;
    this.timer=this.clock.schedule(()=>{this.timer=null;void this.cycle();},ms);
  }
  private release(){
    this.epoch++;
    this.timer?.();this.timer=null;this.watchdog?.();this.watchdog=null;
    this.pending?.abort();this.pending=null;
    const media=this.media,abort=this.mediaAbort;
    this.media=null;this.mediaAbort=null;this.own=null;this.leaseAt=null;this.lastPollExpiry=null;this.cursor=0;
    this.busy=false;
    abort?.abort();media?.dispose();
  }
  dispose=()=>{
    if(this.disposed)return;
    this.disposed=true;this.scope.signal.removeEventListener("abort",this.dispose);this.release();
  };
  private finish(phase:"ended"|"error"){
    this.release();this.publish({phase});
  }
  clearResult=()=>{
    if(this.view.phase!=="ended"&&this.view.phase!=="error")return;
    this.release();this.publish({phase:"idle"});this.schedule(0);
  };
  private armLease(epoch:number){
    this.watchdog?.();
    this.watchdog=this.clock.schedule(()=>{
      this.watchdog=null;
      if(!this.currentEpoch(epoch))return;
      if(!this.liveLease(epoch)){this.finish("error");return;}
      this.armLease(epoch);
    },250);
  }
  private async once(action:DirectVoiceAction|undefined,epoch:number):Promise<unknown>{
    if(!this.currentEpoch(epoch)||this.pending)throw new Error("Call action unavailable");
    const abort=new AbortController();this.pending=abort;
    let cancel=()=>{};
    try{
      const timeout=new Promise<never>((_,reject)=>{
        const fail=()=>{abort.abort();reject(new Error("Voice call request stopped"));};
        abort.signal.addEventListener("abort",()=>reject(new Error("Voice call request stopped")),{once:true});
        cancel=this.clock.schedule(fail,REQUEST_MS);
      });
      const value=await Promise.race([this.request(action,abort.signal),timeout]);
      if(!this.currentEpoch(epoch)||abort.signal.aborted)throw new Error("Voice call request superseded");
      return value;
    }finally{
      cancel();
      if(this.pending===abort)this.pending=null;
    }
  }
  private async signal(call:Descriptor,event:VoiceSignal,epoch:number){
    if(!this.liveLease(epoch))throw new Error("Voice call lease lost");
    const result=await this.once({action:"signal",id:call.id,...event},epoch);
    if(!this.liveLease(epoch)||!record(result)||result.ok!==true)throw new Error("Voice call signaling unconfirmed");
  }
  private async acceptedPoll(call:Descriptor,epoch:number){
    const started=this.clock.mono();
    if(this.leaseAt!==null&&!this.liveLease(epoch))throw new Error("Voice call lease lost");
    const result=status(await this.once({action:"poll",id:call.id,cursor:this.cursor},epoch),this.cursor,true);
    if(this.leaseAt!==null&&!this.liveLease(epoch))throw new Error("Voice call lease lost");
    const next=result.call;
    if(!next||!same(call,next)||next.state!=="accepted"||next.expires_at!==call.expires_at||
      this.clock.wall()>=next.expires_at*1000||this.clock.mono()-started>=LEASE_MS)throw new Error("Voice call unavailable");
    this.leaseAt=started;this.lastPollExpiry=next.expires_at;
    this.armLease(epoch);
    return result;
  }
  private mediaChanged(epoch:number,call:Descriptor,state:VoiceMediaView){
    if(!this.currentEpoch(epoch)||!same(this.own,call))return;
    if(state.phase==="ended"||state.phase==="failed"){this.finish(state.phase==="ended"?"ended":"error");return;}
    this.publish({phase:state.phase,call:{id:call.id,role:call.role},microphone:state.mic,
      canEnableMicrophone:state.canEnableMic,playback:state.playback,canPlayAudio:state.canPlayAudio});
  }
  private async establish(call:Descriptor,epoch:number){
    if(call.state!=="accepted"||!same(this.own,call))throw new Error("Voice acceptance not admitted");
    this.own=call;
    const page=await this.acceptedPoll(call,epoch);
    if(!this.liveLease(epoch))throw new Error("Voice call lease lost");
    const abort=new AbortController();this.mediaAbort=abort;
    const media=this.factory({...call,state:"accepted"},{signal:abort.signal,isCurrent:()=>this.liveLease(epoch)&&same(this.own,call)},
      state=>this.mediaChanged(epoch,call,state));
    if(!this.liveLease(epoch)){media.dispose();throw new Error("Voice call lease lost");}
    this.media=media;
    if(!media.open())throw new Error("Voice peer unavailable");
    if(call.role==="caller"){
      // An answer cannot be admitted before our first acknowledged offer.
      if(page.events.length!==0)throw new Error("Unexpected first caller mailbox");
      const offer=await media.makeOffer();
      if(!offer||!this.liveLease(epoch))throw new Error("Voice offer unavailable");
      await this.signal(call,offer,epoch);
      if(!media.acknowledgeDescription("offer"))throw new Error("Voice offer not acknowledged");
    }
    await this.applyMailbox(call,page,epoch);
  }
  private async applyMailbox(call:Descriptor,page:CallStatus,epoch:number){
    const media=this.media;
    if(!media||!this.liveLease(epoch))throw new Error("Voice call lease lost");
    for(const event of page.events){
      if(!this.liveLease(epoch)||this.media!==media)throw new Error("Voice call superseded");
      if(event.kind==="offer"){
        if(call.role!=="callee")throw new Error("Unexpected voice offer");
        const answer=await media.receiveOffer(event.payload);
        if(!answer||!this.liveLease(epoch))throw new Error("Voice answer unavailable");
        await this.signal(call,answer,epoch);
        if(!media.acknowledgeDescription("answer"))throw new Error("Voice answer not acknowledged");
      }else if(event.kind==="answer"){
        if(call.role!=="caller"||!await media.receiveAnswer(event.payload))throw new Error("Voice answer refused");
      }else if(!await media.receiveCandidate(event.payload))throw new Error("Voice candidate refused");
      if(!this.liveLease(epoch)||this.media!==media)throw new Error("Voice call superseded");
      this.cursor=event.seq;
    }
    if(this.cursor!==page.cursor)throw new Error("Voice cursor mismatch");
    // takeCandidates is destructive. Failed/uncertain sends end the attempt;
    // no event is ever replayed to another call.
    for(const candidate of media.takeCandidates()){
      await this.signal(call,candidate,epoch);
    }
  }
  private async cycle(){
    if(!this.scoped()||this.busy)return;
    const epoch=this.epoch;this.busy=true;
    try{
      if(this.own?.state==="accepted"&&this.media){
        const call=this.own,page=await this.acceptedPoll(call,epoch);
        await this.applyMailbox(call,page,epoch);
      }else if(this.own?.state==="ringing"){
        const call=this.own,next=status(await this.once(undefined,epoch),0,false).call;
        if(!next||!same(call,next)){this.finish("ended");return;}
        if(next.state==="accepted"){await this.establish(next,epoch);}
        else if(next.expires_at!==call.expires_at||this.clock.wall()>=next.expires_at*1000){this.finish("ended");return;}
      }else{
        const next=status(await this.once(undefined,epoch),0,false).call;
        // A status-only accepted/caller descriptor never constitutes consent.
        if(next?.state==="ringing"&&next.role==="callee"&&this.clock.wall()<next.expires_at*1000)
          this.publish({phase:"ringing",call:{id:next.id,role:next.role}});
        else this.publish({phase:"idle"});
      }
    }catch{
      if(this.currentEpoch(epoch)){
        // Clear stale discovery and stop on any failed/denied/malformed
        // lookup. A fresh user-dismissed result may start a new idle lookup;
        // never continue an uncertain active lifetime.
        this.finish("error");
      }
    }finally{
      if(this.currentEpoch(epoch)){this.busy=false;this.schedule(this.own?1000:6000);}
    }
  }
  private passiveAction(){
    if(!this.scoped()||this.own||this.media)return null;
    // Abort a passive status check; never queue an invite/accept behind it.
    this.release();this.busy=true;return this.epoch;
  }
  invite=async(consent:VoiceCallConsent)=>{
    if(consent!==VOICE_CALL_REVIEW_CONSENT||this.view.phase!=="idle")return;
    const epoch=this.passiveAction();if(epoch===null)return;
    this.publish({phase:"inviting"});
    try{
      const next=status(await this.once({action:"invite",consent},epoch),0,false).call;
      if(!next||next.role!=="caller"||next.state!=="ringing"||this.clock.wall()>=next.expires_at*1000)throw new Error("Invite unconfirmed");
      this.own=next;this.publish({phase:"ringing",call:{id:next.id,role:next.role}});
      this.schedule(0);
    }catch{if(this.currentEpoch(epoch))this.finish("error");}
    finally{if(this.currentEpoch(epoch))this.busy=false;}
  };
  acceptMuted=async(call:PresentedVoiceCall,consent:VoiceCallConsent)=>{
    if(consent!==VOICE_CALL_REVIEW_CONSENT||this.view.phase!=="ringing"||call.role!=="callee"||!same(call,presentedCall(this.view)))return;
    const epoch=this.passiveAction();if(epoch===null)return;
    this.publish({phase:"accepting",call});
    try{
      const next=status(await this.once({action:"accept",id:call.id,consent},epoch),0,false).call;
      if(!next||!same(call,next)||next.state!=="accepted")throw new Error("Accept unconfirmed");
      this.own=next;await this.establish(next,epoch);
      this.schedule(1000);
    }catch{if(this.currentEpoch(epoch))this.finish("error");}
    finally{if(this.currentEpoch(epoch))this.busy=false;}
  };
  private async stopExplicit(action:"decline"|"cancel"|"hangup",call:PresentedVoiceCall){
    // Close all media and abort old signaling before a single terminal request.
    this.release();const epoch=this.epoch;this.busy=true;
    this.publish({phase:"ending",call,microphone:"off",canEnableMicrophone:false,playback:"unavailable",canPlayAudio:false});
    try{
      const result=status(await this.once({action,id:call.id},epoch),0,false);
      if(result.call!==null)throw new Error("Voice end unconfirmed");
      if(this.currentEpoch(epoch))this.finish("ended");
    }catch{if(this.currentEpoch(epoch))this.finish("error");}
  }
  decline=(call:PresentedVoiceCall)=>{
    if(this.view.phase==="ringing"&&call.role==="callee"&&same(call,presentedCall(this.view))&&this.scoped())
      void this.stopExplicit("decline",call);
  };
  cancel=(call:PresentedVoiceCall|null)=>{
    if(!this.scoped())return;
    if(this.view.phase==="inviting"&&!call){this.finish("ended");return;}
    if(!call||!same(call,presentedCall(this.view)))return;
    if(this.view.phase==="accepting"){this.finish("ended");return;}
    if(this.view.phase==="ringing"&&call.role==="caller"&&same(call,this.own))void this.stopExplicit("cancel",call);
  };
  end=(call:PresentedVoiceCall)=>{
    if(this.scoped()&&this.own?.state==="accepted"&&same(call,this.own)&&
      (this.view.phase==="accepted"||this.view.phase==="negotiating"||this.view.phase==="connected"))
      void this.stopExplicit("hangup",call);
  };
  private currentMedia(call:PresentedVoiceCall){
    return same(call,this.own)&&this.liveLease(this.epoch)?this.media:null;
  }
  enableMicrophone=(call:PresentedVoiceCall)=>{const media=this.currentMedia(call);if(media?.snapshot().canEnableMic)void media.enableMic();};
  setMuted=(call:PresentedVoiceCall,muted:boolean)=>{this.currentMedia(call)?.setMuted(muted);};
  playAudio=(call:PresentedVoiceCall)=>{const media=this.currentMedia(call);if(media?.snapshot().canPlayAudio)void media.playAudio();};
  stopAudio=(call:PresentedVoiceCall)=>{this.currentMedia(call)?.stopAudio();};
  get actions():VoiceCallActions{
    return {invite:this.invite,acceptMuted:this.acceptMuted,decline:this.decline,cancel:this.cancel,end:this.end,
      enableMicrophone:this.enableMicrophone,setMuted:this.setMuted,playAudio:this.playAudio,stopAudio:this.stopAudio};
  }
}
