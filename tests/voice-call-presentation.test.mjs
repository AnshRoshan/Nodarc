import test from "node:test";
import assert from "node:assert/strict";
import { VOICE_CALL_REVIEW_CONSENT, presentedCall, voiceCallReviewKey, voiceCallMayDismiss, voiceCallStatus } from "../src/voiceCallPresentation.ts";
const caller={id:"a".repeat(64),role:"caller"},callee={id:"b".repeat(64),role:"callee"};

test("voice review and dismissal differ between outgoing setup, incoming offer and active call",()=>{
  assert.equal(VOICE_CALL_REVIEW_CONSENT,"direct-voice-ip-v1");
  assert.equal(voiceCallReviewKey({phase:"idle"}),"invite");
  assert.equal(voiceCallReviewKey({phase:"ringing",call:callee}),"accept:"+callee.id);
  assert.equal(voiceCallReviewKey({phase:"ringing",call:caller}),null);
  for(const view of [{phase:"inviting"},{phase:"accepting",call:callee},
    {phase:"accepted",call:caller,microphone:"off",canEnableMicrophone:false,playback:"unavailable",canPlayAudio:false},
    {phase:"connected",call:caller,microphone:"on",canEnableMicrophone:true,playback:"playing",canPlayAudio:false}]){
    assert.equal(voiceCallReviewKey(view),null);
    assert.equal(voiceCallMayDismiss(view),false);
  }
  assert.equal(voiceCallMayDismiss({phase:"ringing",call:callee}),true);
  assert.equal(voiceCallMayDismiss({phase:"ringing",call:caller}),false);
  assert.equal(voiceCallMayDismiss({phase:"ended"}),true);
});

test("signaling acceptance does not claim connected media; unknown end causes stay generic",()=>{
  assert.match(voiceCallStatus({phase:"ringing",call:caller}),/audio not connected/);
  assert.match(voiceCallStatus({phase:"accepted",call:caller,microphone:"off",canEnableMicrophone:false,playback:"unavailable",canPlayAudio:false}),/accepted · audio not connected/);
  assert.equal(voiceCallStatus({phase:"negotiating",call:caller,microphone:"off",canEnableMicrophone:false,playback:"unavailable",canPlayAudio:false}),"Connecting audio…");
  assert.equal(voiceCallStatus({phase:"connected",call:caller,microphone:"muted",canEnableMicrophone:true,playback:"blocked",canPlayAudio:true}),"Voice connected");
  assert.equal(voiceCallStatus({phase:"ended"}),"Call ended");
  assert.equal(voiceCallStatus({phase:"error"}),"Call unavailable or stopped");
});

test("malformed or stale-looking call ID cannot become a review target",()=>{
  for(const call of [{id:"short",role:"callee"},{id:"A".repeat(64),role:"callee"},{id:"a".repeat(64),role:"observer"},null]){
    const view={phase:"ringing",call};
    assert.equal(presentedCall(view),null);assert.equal(voiceCallReviewKey(view),null);
    assert.equal(voiceCallStatus(view),"Call details are unavailable.");
  }
  assert.equal(presentedCall({phase:"accepting",call:caller}),null);
  assert.deepEqual(presentedCall({phase:"ringing",call:{...callee,payload:"do not retain"}}),callee);
});
