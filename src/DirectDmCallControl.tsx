import {
  Box, Button, Checkbox, Flex, IconButton, Modal, ModalBody, ModalCloseButton,
  ModalContent, ModalFooter, ModalHeader, ModalOverlay, Stack, Text, VisuallyHidden,
} from "@chakra-ui/react";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { LuMic, LuMicOff, LuPhone, LuPhoneIncoming, LuPhoneOff, LuVolume2 } from "react-icons/lu";
import {
  VOICE_CALL_REVIEW_CONSENT, presentedCall, voiceCallMayDismiss, voiceCallReviewKey,
  voiceCallStatus, type VoiceCallActions, type VoiceCallView,
} from "./voiceCallPresentation";

type Props = {
  /** Opaque current conversation incarnation, not merely an equal account ID. */
  scopeKey:string;
  /** Peer label comes from the already authorized organization roster. */
  peerLabel:string;
  enabled:boolean;
  supported:boolean;
  view:VoiceCallView;
  actions:VoiceCallActions;
  beforeOpen?:()=>boolean;
  onOpenChange?:(open:boolean)=>void;
  onDismissResult?:()=>void;
};

// The presenter never discovers offers, requests permission, or changes media.
// Its eventual controller must own current-scope admission and release.
export default function DirectDmCallControl({scopeKey,enabled,...props}:Props) {
  if (!enabled || !scopeKey) return null;
  return <ScopedCallControl key={JSON.stringify([scopeKey,props.supported])} {...props}/>;
}
function ScopedCallControl({peerLabel,supported,view,actions,beforeOpen,onOpenChange,onDismissResult}:Omit<Props,"scopeKey"|"enabled">) {
  const trigger=useRef<HTMLButtonElement>(null);
  const [open,setOpen]=useState(false);
  const notify=useRef(onOpenChange);notify.current=onOpenChange;
  const opened=useRef(false);
  useLayoutEffect(()=>()=>{if(opened.current){opened.current=false;notify.current?.(false)}},[]);
  function openPanel(){if(opened.current||beforeOpen?.()===false)return;opened.current=true;notify.current?.(true);setOpen(true)}
  function closePanel(){
    if(!opened.current)return;
    opened.current=false;notify.current?.(false);setOpen(false);
    if(view.phase==="ended"||view.phase==="error")onDismissResult?.();
  }
  const peer=peerLabel.trim() || "Teammate";
  const incoming=view.phase==="ringing" && presentedCall(view)?.role==="callee";
  const label=!supported ? "Voice calling unavailable"
    : incoming ? `Incoming voice call from ${peer}`
    : view.phase==="idle" ? `Voice call with ${peer}` : `Voice call status with ${peer}`;
  return <>
    <Box position="relative" flexShrink={0}>
      <IconButton ref={trigger} type="button" variant="ghost" color={incoming?"accent.base":"ink.muted"}
        size="sm" aria-label={label} title={label} aria-haspopup="dialog"
        icon={incoming?<LuPhoneIncoming/>:<LuPhone/>} isDisabled={!supported}
        w={{base:"44px",md:"32px"}} h={{base:"44px",md:"32px"}} minW={{base:"44px",md:"32px"}}
        sx={{"@media (pointer: coarse)":{width:"44px",height:"44px",minWidth:"44px",minHeight:"44px"}}}
        onClick={openPanel}/>
      {incoming && <Box aria-hidden="true" position="absolute" right="3px" top="3px"
        boxSize="8px" borderRadius="full" pointerEvents="none" bg="accent.base"/>}
    </Box>
    <VisuallyHidden role="status" aria-live="polite">
      {incoming && supported && <span key={presentedCall(view)?.id}>{label}</span>}
    </VisuallyHidden>
    {open && supported && <VoiceCallPanel peerLabel={peer} view={view} actions={actions} finalFocusRef={trigger}
      close={closePanel}/>}
  </>;
}

export function VoiceCallPanel({peerLabel,view,actions,finalFocusRef,close}: {
  peerLabel:string;
  view:VoiceCallView;
  actions:VoiceCallActions;
  finalFocusRef?:RefObject<HTMLButtonElement>;
  close:()=>void;
}) {
  const heading=useRef<HTMLHeadingElement>(null);
  const endingControl=useRef<HTMLButtonElement>(null);
  const consentRef=useRef<string|null>(null);
  const [consent,setConsent]=useState<string|null>(null);
  const reviewKey=voiceCallReviewKey(view);
  const call=presentedCall(view);
  const invalid="call" in view && !call;
  const dismissible=invalid || voiceCallMayDismiss(view);
  const reviewed=reviewKey!==null && consent===reviewKey;
  useLayoutEffect(()=>{
    consentRef.current=null;setConsent(null);
  },[reviewKey]);
  function selectConsent(checked:boolean) {
    const next=checked?reviewKey:null;
    consentRef.current=next;setConsent(next);
  }
  function useConsent(callback:()=>void) {
    if (!reviewKey || consentRef.current!==reviewKey) return;
    // One review, one explicit action. The injected controller remains the
    // authority for single-flight mutations and uncertain responses.
    consentRef.current=null;setConsent(null);callback();
  }
  const mic="microphone" in view?view.microphone:null;
  const playback="playback" in view?view.playback:null;
  const canEnableMicrophone="canEnableMicrophone" in view && view.canEnableMicrophone;
  const canPlayAudio="canPlayAudio" in view && view.canPlayAudio;
  const mediaPhase=!!call && (view.phase==="accepted" || view.phase==="negotiating" || view.phase==="connected");
  const minH="44px";
  return <Modal isOpen onClose={()=>{if(dismissible)close()}} closeOnEsc={dismissible}
    closeOnOverlayClick={dismissible} initialFocusRef={heading} finalFocusRef={finalFocusRef}
    isCentered size={{base:"xs",sm:"sm"}} scrollBehavior="inside" motionPreset="none">
    <ModalOverlay bg="blackAlpha.600"/>
    <ModalContent bg="surface.panel" border="1px solid" borderColor="surface.border" mx={3}
      onKeyDown={event=>{
        if (event.key==="Escape" && !event.nativeEvent.isComposing && !dismissible) {
          event.preventDefault();event.stopPropagation();endingControl.current?.focus({preventScroll:true});
        }
      }}>
      <ModalHeader pb={2} pr={dismissible?14:6}><Text as="h2" ref={heading} tabIndex={-1}
        fontSize="md" fontWeight="semibold" overflowWrap="anywhere">Voice call · {peerLabel}</Text></ModalHeader>
      {dismissible && <ModalCloseButton aria-label="Close voice call panel" minW="44px" minH="44px"/>}
      <ModalBody>
        <Text role="status" fontWeight="medium" color={view.phase==="connected"?"state.ok":"ink.base"}>
          {voiceCallStatus(view)}
        </Text>
        {!invalid && <>
          <Text fontSize="xs" color="ink.muted" mt={1}>
            Voice only. Keep this conversation and tab open during a call.
          </Text>
          {reviewKey && <Stack spacing={3} mt={4}>
            <Text fontSize="sm">
              A direct connection may reveal your network addresses to {peerLabel}. The connection may fail across networks.
              Your microphone stays off until you enable it separately after acceptance.
            </Text>
            <Checkbox minH="44px" isChecked={reviewed} onChange={event=>selectConsent(event.target.checked)}>
              <Text fontSize="sm">I understand the direct connection disclosure.</Text>
            </Checkbox>
            {view.phase==="idle" ?
              <Button type="button" minH={minH} colorScheme="brand" leftIcon={<LuPhone/>}
                isDisabled={!reviewed} onClick={()=>useConsent(()=>actions.invite(VOICE_CALL_REVIEW_CONSENT))}>
                Start voice call
              </Button> : call?.role==="callee" && <Flex gap={2} wrap="wrap">
                <Button type="button" minH={minH} colorScheme="brand" flex="1 1 128px" isDisabled={!reviewed}
                  onClick={()=>useConsent(()=>actions.acceptMuted(call,VOICE_CALL_REVIEW_CONSENT))}>
                  Accept muted
                </Button>
                <Button type="button" minH={minH} variant="outline" flex="1 1 96px" onClick={()=>actions.decline(call)}>
                  Decline
                </Button>
              </Flex>}
          </Stack>}
          {mediaPhase && call && <Stack spacing={3} mt={4}>
            <Box borderTopWidth="1px" borderColor="surface.border" pt={3}>
              <Text fontSize="sm" fontWeight="medium">Microphone</Text>
              <Text role="status" fontSize="xs" color="ink.muted" mb={2}>
                {mic==="off"?(canEnableMicrophone?"Off · not sharing your microphone":"Off · waiting for audio setup"):mic==="requesting"?"Waiting for permission…":
                  mic==="on"?"On":mic==="muted"?"Muted":"Microphone unavailable. You can remain muted."}
              </Text>
              {(mic==="off" || mic==="error") && <Button type="button" minH={minH} size="sm" variant="outline"
                leftIcon={<LuMic/>} isDisabled={!canEnableMicrophone} onClick={()=>actions.enableMicrophone(call)}>Enable microphone</Button>}
              {mic==="requesting" && <Button type="button" minH={minH} size="sm" variant="outline"
                onClick={()=>actions.setMuted(call,true)}>Cancel microphone request</Button>}
              {(mic==="on" || mic==="muted") && <Button type="button" minH={minH} size="sm" variant="outline"
                leftIcon={mic==="on"?<LuMicOff/>:<LuMic/>} aria-label={mic==="on"?"Mute microphone":"Unmute microphone"}
                onClick={()=>actions.setMuted(call,mic==="on")}>{mic==="on"?"Mute microphone":"Unmute microphone"}</Button>}
            </Box>
            <Box borderTopWidth="1px" borderColor="surface.border" pt={3}>
              <Text fontSize="sm" fontWeight="medium">Call audio</Text>
              <Text role="status" fontSize="xs" color="ink.muted" mb={2}>
                {playback==="unavailable"?"Remote audio is not available yet.":playback==="ready"?"Audio ready to play.":
                  playback==="starting"?"Starting audio…":playback==="playing"?"Playing call audio.":"Playback was blocked. Choose Play call audio."}
              </Text>
              {(playback==="ready" || playback==="blocked") && <Button type="button" minH={minH} size="sm" variant="outline"
                leftIcon={<LuVolume2/>} isDisabled={!canPlayAudio} onClick={()=>actions.playAudio(call)}>Play call audio</Button>}
              {playback==="playing" && actions.stopAudio && <Button type="button" minH={minH} size="sm" variant="outline"
                onClick={()=>actions.stopAudio?.(call)}>Stop call audio</Button>}
            </Box>
          </Stack>}
          {view.phase==="error" && <Text fontSize="sm" color="ink.muted" mt={2}>
            No automatic retry was requested. Review the call status before starting again.
          </Text>}
        </>}
      </ModalBody>
      <ModalFooter gap={2} flexWrap="wrap">
        {!invalid && (view.phase==="inviting" || view.phase==="accepting" ||
          (view.phase==="ringing" && call?.role==="caller")) &&
          <Button ref={endingControl} type="button" minH={minH} variant="outline"
            onClick={()=>actions.cancel(call)}>Cancel call</Button>}
        {mediaPhase && call && <Button ref={endingControl} type="button" minH={minH}
          colorScheme="red" leftIcon={<LuPhoneOff/>} onClick={()=>actions.end(call)}>End call</Button>}
        {dismissible && <Button type="button" minH={minH} variant="ghost" onClick={close}>Close panel</Button>}
      </ModalFooter>
    </ModalContent>
  </Modal>;
}
