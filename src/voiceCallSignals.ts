// Versioned direct voice signaling limits. Never reuse the file-data channel
// SDP grammar or accept a relay/other-media candidate for this local policy.
export const VOICE_SIGNAL_BYTES = 64 * 1024;
export const VOICE_SIGNAL_EVENTS = 64;
export const VOICE_SDP_BYTES = 16 * 1024;
export const VOICE_CANDIDATE_BYTES = 2 * 1024;
export type VoiceCallGrant = { id:string; role:"caller"|"callee"; state:"accepted"; mode:"voice"; expires_at:number };
export type VoiceSignal = { kind:"offer"|"answer"|"candidate"; payload:string };
const encoder = new TextEncoder();
export function voiceBytes(value:string){return encoder.encode(value).length;}
function record(v:unknown):Record<string,unknown>|null {
  return v!==null&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:null;
}
export function acceptedVoiceGrant(value:unknown):VoiceCallGrant|null {
  const v=record(value);
  if(!v||typeof v.id!=="string"||!/^([0-9a-f]{64})$/.test(v.id)||
    (v.role!=="caller"&&v.role!=="callee")||v.state!=="accepted"||v.mode!=="voice"||
    typeof v.expires_at!=="number"||!Number.isSafeInteger(v.expires_at)||v.expires_at<=0||
    v.expires_at>Math.floor(Number.MAX_SAFE_INTEGER/1000))return null;
  return {id:v.id,role:v.role,state:"accepted",mode:"voice",expires_at:v.expires_at};
}

export function voiceHostUdpCandidate(value:unknown):value is string {
  if(typeof value!=="string"||voiceBytes(value)>VOICE_CANDIDATE_BYTES||
    !value.startsWith("candidate:")||/[\x00-\x1f\x7f-\x9f]/.test(value))return false;
  const words=value.split(/ +/);
  return words.length>=8&&words[0].length>10&&words[1]==="1"&&words[2].toLowerCase()==="udp"&&
    /^\d+$/.test(words[3])&&!!words[4]&&/^\d+$/.test(words[5])&&
    Number(words[5])>0&&Number(words[5])<=65535&&words[6]==="typ"&&words[7]==="host"&&words.lastIndexOf("typ")===6;
}

export function voiceCandidate(value:unknown):RTCIceCandidateInit|null {
  if(typeof value!=="string"||voiceBytes(value)>VOICE_CANDIDATE_BYTES)return null;
  let parsed:unknown;try{parsed=JSON.parse(value);}catch{return null;}
  const c=record(parsed);
  if(!c||Object.keys(c).some(key=>!["candidate","sdpMid","sdpMLineIndex","usernameFragment"].includes(key))||
    !voiceHostUdpCandidate(c.candidate))return null;
  const {sdpMid,sdpMLineIndex,usernameFragment}=c;
  if(sdpMid!=null&&(typeof sdpMid!=="string"||!sdpMid||voiceBytes(sdpMid)>64||/[\x00-\x1f\x7f-\x9f]/.test(sdpMid)))return null;
  if(sdpMLineIndex!=null&&sdpMLineIndex!==0)return null;
  if(sdpMid==null&&sdpMLineIndex==null)return null;
  if(usernameFragment!=null&&(typeof usernameFragment!=="string"||!usernameFragment||
    voiceBytes(usernameFragment)>256||/[\x00-\x1f\x7f-\x9f]/.test(usernameFragment)))return null;
  return {candidate:c.candidate,sdpMid:sdpMid??null,sdpMLineIndex:sdpMLineIndex??null,usernameFragment:usernameFragment??null};
}

export function voiceSdp(value:unknown):value is string {
  if(typeof value!=="string"||voiceBytes(value)>VOICE_SDP_BYTES||
    !/^v=0\r?\n/.test(value)||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(value))return false;
  let media=0,mux=false,fingerprint:string|null=null;
  for(const line of value.split(/\r?\n/)){
    if(/^m=/i.test(line)){
      const m=/^m=audio ([1-9]\d{0,4}) UDP\/TLS\/RTP\/SAVPF (?:\d+)(?: \d+)*$/.exec(line);
      if(!m||Number(m[1])>65535||++media!==1)return false;
    }else if(/^a=rtcp-mux$/i.test(line)){
      if(line!=="a=rtcp-mux"||!media)return false;
      mux=true;
    }else if(/^a=fingerprint:/i.test(line)){
      const match=/^a=fingerprint:([^ ]+) ((?:[0-9a-fA-F]{2}:){31}[0-9a-fA-F]{2})$/.exec(line);
      if(!match||match[1].toLowerCase()!=="sha-256")return false;
      const normalized=match[2].toLowerCase();
      if(fingerprint!==null&&fingerprint!==normalized)return false;
      fingerprint=normalized;
    }else if(/^a=candidate:/i.test(line)){
      if(!line.startsWith("a=candidate:")||!voiceHostUdpCandidate(line.slice(2)))return false;
    }else if(/^a=(?:crypto:|sctp|sendonly\b|recvonly\b|inactive\b)/i.test(line))return false;
  }
  return media===1&&mux&&fingerprint!==null;
}

/** Inspect selected pairs only, never return or log addresses, SDP or full stats. */
export function voiceTransport(report:RTCStatsReport):"unknown"|"host-udp"|"unsupported" {
  let verified=0,unknown=false,unsupported=false;
  report.forEach(stat=>{
    if(stat.type!=="transport")return;
    if(typeof stat.selectedCandidatePairId!=="string"){unknown=true;return;}
    const pair=report.get(stat.selectedCandidatePairId);
    if(!pair||pair.type!=="candidate-pair"||pair.state!=="succeeded"||typeof pair.localCandidateId!=="string"||typeof pair.remoteCandidateId!=="string"){
      unknown=true;return;
    }
    const local=report.get(pair.localCandidateId),remote=report.get(pair.remoteCandidateId);
    if(!local||!remote||typeof local.candidateType!=="string"||typeof remote.candidateType!=="string"||
      typeof local.protocol!=="string"||typeof remote.protocol!=="string"){unknown=true;return;}
    if(local.candidateType!=="host"||remote.candidateType!=="host"||
       local.protocol.toLowerCase()!=="udp"||remote.protocol.toLowerCase()!=="udp")unsupported=true;
    else verified++;
  });
  return unsupported?"unsupported":verified>0&&!unknown?"host-udp":"unknown";
}
