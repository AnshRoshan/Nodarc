// Presentation-only contract for an injected, scoped voice call controller.
// A signaling acceptance is not evidence that peer media is connected.
export const VOICE_CALL_REVIEW_CONSENT = "direct-voice-ip-v1" as const;
export type VoiceCallConsent = typeof VOICE_CALL_REVIEW_CONSENT;
export type PresentedVoiceCall = Readonly<{ id:string; role:"caller" | "callee" }>;
export type VoiceMicrophone = "off" | "requesting" | "on" | "muted" | "error";
export type VoicePlayback = "unavailable" | "ready" | "starting" | "playing" | "blocked";
export type VoiceCallView =
  | { phase:"idle" | "inviting" | "ended" | "error" }
  | { phase:"ringing" | "accepting"; call:PresentedVoiceCall }
  | { phase:"accepted" | "negotiating" | "connected" | "ending"; call:PresentedVoiceCall;
      microphone:VoiceMicrophone; canEnableMicrophone:boolean; playback:VoicePlayback; canPlayAudio:boolean };

export type VoiceCallActions = {
  invite: (consent:VoiceCallConsent) => void;
  acceptMuted: (call:PresentedVoiceCall, consent:VoiceCallConsent) => void;
  decline: (call:PresentedVoiceCall) => void;
  // For pending invitation/acceptance this stops the local attempt; a
  // controller must not turn a callee's pending accept into caller-only cancel.
  cancel: (call:PresentedVoiceCall | null) => void;
  end: (call:PresentedVoiceCall) => void;
  enableMicrophone: (call:PresentedVoiceCall) => void;
  setMuted: (call:PresentedVoiceCall, muted:boolean) => void;
  playAudio: (call:PresentedVoiceCall) => void;
  stopAudio?: (call:PresentedVoiceCall) => void;
};

export function presentedCall(view:VoiceCallView): PresentedVoiceCall | null {
  if (!("call" in view)) return null;
  const call=view.call;
  if (!call || typeof call.id !== "string" || !/^[a-f0-9]{64}$/.test(call.id) ||
      (call.role !== "caller" && call.role !== "callee") ||
      (view.phase === "accepting" && call.role !== "callee")) return null;
  return { id:call.id, role:call.role };
}
export function voiceCallReviewKey(view:VoiceCallView): string | null {
  if (view.phase === "idle") return "invite";
  const call=presentedCall(view);
  return view.phase === "ringing" && call?.role === "callee" ? "accept:" + call.id : null;
}
export function voiceCallMayDismiss(view:VoiceCallView): boolean {
  return view.phase === "idle" || view.phase === "ended" || view.phase === "error" ||
    (view.phase === "ringing" && presentedCall(view)?.role === "callee");
}
export function voiceCallStatus(view:VoiceCallView): string {
  if ("call" in view && !presentedCall(view)) return "Call details are unavailable.";
  switch (view.phase) {
    case "idle": return "Review voice call";
    case "inviting": return "Requesting a call…";
    case "ringing": return view.call.role === "callee" ? "Incoming voice call" : "Waiting for acceptance · audio not connected";
    case "accepting": return "Confirming acceptance · audio not connected";
    case "accepted": return "Call accepted · audio not connected";
    case "negotiating": return "Connecting audio…";
    case "connected": return "Voice connected";
    case "ending": return "Ending call…";
    case "ended": return "Call ended";
    case "error": return "Call unavailable or stopped";
  }
}
