import {
  Box, Button, Checkbox, HStack, IconButton, Input, Modal, ModalBody,
  ModalCloseButton, ModalContent, ModalFooter, ModalHeader, ModalOverlay,
  Progress, Spinner, Text, Tooltip, VStack,
} from "@chakra-ui/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { VscFileSymlinkFile } from "react-icons/vsc";
import { createDirectDmController, readDirectDmOfferStatus } from "./directDmClient";
import { DIRECT_IP_CONSENT, DirectDmActionBusy, DirectDmScope, DirectDmView, watchIncomingDirectDmOffer } from "./directDmSignaling";
import type { DirectDmController } from "./directDmSignaling";
import { directDmPanelKey, DirectDmPanelScope, safeDirectSelection, incomingConsentKey, verifiedReceipt, directProgress, bindDirectDmPanelExit } from "./directDmPanelState";

type Controller = Pick<DirectDmController,"current"|"start"|"invite"|"accept"|"cancel"|"takeReceipt"|"dispose">;
type Factory = (scope:DirectDmScope, changed:(view:DirectDmView)=>void)=>Controller;
type Probe = (scope:DirectDmScope, signal:AbortSignal)=>Promise<unknown>;

type Props = {
  scope: DirectDmPanelScope | null;
  enabled: boolean;
  beforeOpen: () => void | boolean;
  onOpenChange?: (open:boolean)=>void;
  factory?: Factory;
  probe?: Probe;
  supported?: () => boolean;
};

const supportedBrowser = () => typeof RTCPeerConnection === "function" && !!globalThis.crypto?.subtle && window.isSecureContext;
const bytes = (n:number)=>n>=1024*1024?`${(n/(1024*1024)).toFixed(1)} MiB`:n>=1024?`${(n/1024).toFixed(1)} KiB`:`${n} bytes`;

// An authenticated visible DM owns this entire control. A changed key cannot
// retain an invite, chosen file, consent, peer connection or receipt.
export default function DirectDmTransferControl({scope,enabled,beforeOpen,onOpenChange,factory=createDirectDmController,probe=readDirectDmOfferStatus,supported=supportedBrowser}:Props){
  if(!scope||!enabled)return null;
  return <ScopedControl key={directDmPanelKey(scope)} scope={scope} beforeOpen={beforeOpen} onOpenChange={onOpenChange} factory={factory} probe={probe} supported={supported}/>;
}

function ScopedControl({scope,beforeOpen,onOpenChange,factory,probe,supported}:{scope:DirectDmPanelScope;beforeOpen:()=>void|boolean;onOpenChange?:(open:boolean)=>void;factory:Factory;probe:Probe;supported:()=>boolean}){
  const [open,setOpen]=useState(false);
  const [incoming,setIncoming]=useState(false);
  const stopIndicator=useRef<()=>void>(()=>{});
  const notify=useRef(onOpenChange);notify.current=onOpenChange;
  useLayoutEffect(()=>{
    if(open||!supported())return;
    let active=true,pageGone=false;
    let lifetime:AbortController|undefined;
    const pause=()=>{
      lifetime?.abort();
      lifetime=undefined;
      setIncoming(false);
    };
    const resume=()=>{
      if(!active||pageGone||document.hidden||lifetime)return;
      const abort=new AbortController();
      lifetime=abort;
      const statusScope:DirectDmScope={
        viewerId:scope.viewer.id,peerId:scope.peer.id,orgId:scope.orgId,
        signal:abort.signal,
        isCurrent:()=>active&&!pageGone&&!document.hidden&&lifetime===abort&&!abort.signal.aborted,
      };
      watchIncomingDirectDmOffer(statusScope,signal=>probe(statusScope,signal),setIncoming);
    };
    const visibility=()=>{if(document.hidden)pause();else resume();};
    const hide=()=>{pageGone=true;pause();};
    const show=()=>{pageGone=false;resume();};
    const stop=()=>{active=false;pause();};
    stopIndicator.current=stop;
    document.addEventListener("visibilitychange",visibility);
    window.addEventListener("pagehide",hide);
    window.addEventListener("pageshow",show);
    resume();
    return ()=>{
      stop();
      document.removeEventListener("visibilitychange",visibility);
      window.removeEventListener("pagehide",hide);
      window.removeEventListener("pageshow",show);
    };
  },[open,scope.viewer.id,scope.peer.id,scope.orgId,probe,supported]);
  useLayoutEffect(()=>{
    if(!open)return;
    notify.current?.(true);
    return ()=>notify.current?.(false);
  },[open]);
  const label=incoming&&!open?"Direct file transfer: incoming invitation":"Direct file transfer";
  return <>
    <Box position="relative">
      <Tooltip label={label} openDelay={350}>
        <IconButton aria-label={label} title={label} variant="ghost" color="ink.muted" size="sm"
          icon={<VscFileSymlinkFile/>}
          onClick={()=>{if(!document.hidden&&beforeOpen()!==false){stopIndicator.current();setOpen(true);}}}/>
      </Tooltip>
      {incoming&&!open&&<Box aria-hidden="true" position="absolute" top={1} right={1}
        boxSize={2} borderRadius="full" bg="accent.base" pointerEvents="none"/>}
    </Box>
    {open&&<TransferDialog scope={scope} factory={factory} supported={supported} onClose={()=>setOpen(false)}/>}
  </>;
}

function TransferDialog({scope,factory,supported,onClose}:{scope:DirectDmPanelScope;factory:Factory;supported:()=>boolean;onClose:()=>void}){
  const closeRef=useRef<HTMLButtonElement>(null);
  const sessionRef=useRef<{controller:Controller;abort:AbortController}|null>(null);
  const live=useRef(false);
  const locked=useRef(false);
  const closeCallback=useRef(onClose);closeCallback.current=onClose;
  const [view,setView]=useState<DirectDmView>({state:"checking"});
  const [unsupported,setUnsupported]=useState(false);
  const [file,setFile]=useState<File|null>(null);
  const [senderConsent,setSenderConsent]=useState<File|null>(null);
  const [recipientConsent,setRecipientConsent]=useState<string|null>(null);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const [requested,setRequested]=useState(false);
  const urls=useRef(new Map<string,ReturnType<typeof setTimeout>>());

  function releaseUrls(){
    urls.current.forEach((timer,url)=>{clearTimeout(timer);URL.revokeObjectURL(url);});
    urls.current.clear();
  }
  function dispose(){
    live.current=false;
    const session=sessionRef.current;
    sessionRef.current=null;
    if(session){session.abort.abort();session.controller.dispose();}
    releaseUrls();
  }
  function close(){
    if(!live.current)return;
    // Loss of pane/account/visibility never sends an extra network action.
    // Explicit Decline or Cancel performs a one-shot scoped server action.
    dispose();
    closeCallback.current();
  }

  useLayoutEffect(()=>{
    live.current=true;
    if(!supported()||document.hidden){
      setUnsupported(true);
    }else{
      const abort=new AbortController();
      const current=()=>live.current&&!abort.signal.aborted&&!document.hidden&&sessionRef.current?.abort===abort;
      try {
        const controller=factory({
          viewerId:scope.viewer.id,peerId:scope.peer.id,orgId:scope.orgId,
          signal:abort.signal,isCurrent:current,
        },next=>{if(current())setView(next);});
        sessionRef.current={controller,abort};
        void controller.start().catch(()=>{if(current())setView({state:"failed"});});
      }catch{
        abort.abort();
        setView({state:"failed"});
      }
    }
    const detachExit=bindDirectDmPanelExit(document,window,close);
    return ()=>{
      detachExit();
      dispose();
    };
  },[]);

  const offerKey=incomingConsentKey(view);
  const progress=directProgress(view);
  const active=["waiting","negotiating","transferring"].includes(view.state);

  useEffect(()=>{
    // Keep a file only in an explicit idle sender selection. The controller
    // takes ownership after invite; the UI never persists that File.
    if(view.state!=="idle"){setFile(null);setSenderConsent(null);}
  },[view.state]);
  // A replacement invitation always needs fresh consent, even if the old ID
  // later reappears. A refresh of the identical offer must not erase it.
  useEffect(()=>setRecipientConsent(null),[offerKey]);

  const currentSession=()=>{
    const session=sessionRef.current;
    return live.current&&!document.hidden&&!session?.abort.signal.aborted?session:null;
  };
  async function run(action:(controller:Controller)=>Promise<void>, consumeChoice?:()=>void){
    const session=currentSession();
    if(!session||locked.current)return;
    locked.current=true;setBusy(true);setNotice("");
    let didNotStart=false;
    try{await action(session.controller);}
    catch(error){
      didNotStart=error instanceof DirectDmActionBusy;
      if(currentSession()===session)setNotice(didNotStart
        ?"This action was not sent because the transfer status is updating. Review the status and try again."
        :"The transfer status changed. Review the current status before trying again.");
    }finally{
      if(currentSession()===session){
        // A read-only poll can overlap a click. Keep the *same* in-memory
        // choice for a fresh click only; never queue or retry an action here.
        if(!didNotStart)consumeChoice?.();
        locked.current=false;setBusy(false);
      }
    }
  }

  function invite(){
    const session=currentSession();
    if(!session||!file||senderConsent!==file||!safeDirectSelection(file)||session.controller.current.state!=="idle"||locked.current)return;
    const chosen=file;
    void run(controller=>controller.invite(chosen,DIRECT_IP_CONSENT),()=>{
      setFile(null);setSenderConsent(null);
    });
  }
  function accept(){
    const session=currentSession(),offer=view.transfer;
    if(!session||!offer||!offerKey||recipientConsent!==offerKey||incomingConsentKey(session.controller.current)!==offerKey||locked.current)return;
    void run(controller=>controller.accept(offer.id,DIRECT_IP_CONSENT),()=>setRecipientConsent(null));
  }
  function cancel(action: "decline" | "leave"){
    const id=view.transfer?.id;
    if(id)void run(controller=>controller.cancel(id,action));
  }

  function save(){
    const session=currentSession(),expected=view.transfer;
    if(!session||locked.current||requested||view.state!=="received"||!expected||
      session.controller.current.state!=="received")return;
    locked.current=true;
    let url:string|undefined;
    let anchor:HTMLAnchorElement|undefined;
    try{
      const receipt=session.controller.takeReceipt();
      if(currentSession()!==session||!verifiedReceipt(receipt,expected))throw new Error();
      url=URL.createObjectURL(receipt.blob);
      anchor=document.createElement("a");
      anchor.href=url;anchor.download=receipt.name;anchor.style.display="none";
      document.body.appendChild(anchor);
      anchor.click();
      const objectUrl=url;
      urls.current.set(objectUrl,setTimeout(()=>{URL.revokeObjectURL(objectUrl);urls.current.delete(objectUrl);},1000));
      url=undefined;
      setRequested(true);
      setNotice("Download requested. Saving to disk is controlled by your browser.");
    }catch{
      if(currentSession()===session)setNotice("The verified file could not be saved. It has been released.");
    }finally{
      anchor?.remove();
      if(url)URL.revokeObjectURL(url);
      locked.current=false;
    }
  }

  return (
    <Modal isOpen onClose={close} initialFocusRef={closeRef} isCentered size={{base:"xs",sm:"md"}} scrollBehavior="inside">
      <ModalOverlay bg="blackAlpha.600"/>
      <ModalContent bg="surface.panel" border="1px solid" borderColor="surface.border" mx={3}>
        <ModalHeader fontSize="md">Direct file transfer · {scope.peer.name||"Teammate"}</ModalHeader>
        <ModalCloseButton aria-label="Close direct transfer"/>
        <ModalBody>
          <VStack align="stretch" spacing={3}>
            <Box border="1px solid" borderColor="surface.border" borderRadius="md" p={3}>
              <Text fontSize="sm" fontWeight="semibold">Direct network connection</Text>
              <Text fontSize="xs" color="ink.muted" mt={1}>
                Both people must agree. A direct connection can expose your network/IP address to the other participant.
                This workspace uses its server for authenticated connection signaling, not the file bytes. No external relay or STUN/TURN is configured.
                Network or browser restrictions may prevent direct transfer; nothing is uploaded as a fallback.
              </Text>
            </Box>
            <Text fontSize="xs" color="ink.muted">One file, 1 byte–16 MiB. Keep this panel and conversation visible. Closing stops local transfer; any pending server offer expires. Already shared bytes cannot be recalled.</Text>
            {notice&&<Text fontSize="sm" role="status">{notice}</Text>}
            {unsupported?<Text role="status" fontSize="sm">Direct transfer requires a supported secure browser with WebRTC and Web Crypto.</Text>:
              view.state==="checking"?<HStack role="status"><Spinner size="sm"/><Text fontSize="sm">Checking this conversation…</Text></HStack>:null}
            {!unsupported&&view.state==="idle"&&(
              <VStack align="stretch" spacing={2}>
                <Input type="file" aria-label="Choose one file" p={1} size="sm" isDisabled={busy}
                  onChange={e=>{
                    const selected=e.currentTarget.files?.[0]??null;e.currentTarget.value="";
                    setSenderConsent(null);setNotice("");
                    if(!safeDirectSelection(selected)){
                      setFile(null);if(selected)setNotice("Choose a single safe-named, nonempty file of at most 16 MiB.");return;
                    }
                    setFile(selected);
                  }}/>
                {file&&<>
                  <Text fontSize="sm" overflowWrap="anywhere">{file.name} · {bytes(file.size)}</Text>
                  <Checkbox size="sm" isChecked={senderConsent===file} isDisabled={busy}
                    onChange={e=>setSenderConsent(e.target.checked?file:null)}>I consent to direct connection and possible peer IP/address exposure.</Checkbox>
                </>}
                <Button size="sm" colorScheme="brand" isDisabled={!file||senderConsent!==file} isLoading={busy} onClick={invite}>
                  Invite to receive file
                </Button>
              </VStack>
            )}
            {!unsupported&&view.state==="incoming"&&view.transfer&&(
              <VStack align="stretch" spacing={2}>
                <Text fontWeight="semibold" fontSize="sm">Incoming file invitation</Text>
                <Text fontSize="sm" overflowWrap="anywhere">{view.transfer.name} · {bytes(view.transfer.size)}</Text>
                <Text fontSize="xs" color="ink.muted">You decide whether to accept. Nothing is received or downloaded merely by reviewing this invitation.</Text>
                <Checkbox size="sm" isChecked={offerKey!==null&&recipientConsent===offerKey}
                  isDisabled={!offerKey||busy} onChange={e=>setRecipientConsent(e.target.checked?offerKey:null)}>
                  I consent to direct connection and possible peer IP/address exposure.
                </Checkbox>
                <HStack wrap="wrap" justify="flex-end">
                  <Button size="sm" variant="ghost" isDisabled={busy} onClick={()=>cancel("decline")}>Decline invitation</Button>
                  <Button size="sm" colorScheme="brand" isLoading={busy} isDisabled={!offerKey||recipientConsent!==offerKey} onClick={accept}>Accept file</Button>
                </HStack>
              </VStack>
            )}
            {!unsupported&&active&&(
              <VStack align="stretch" spacing={2}>
                <Text role="status" fontSize="sm">{view.state==="waiting"?"Waiting for the recipient to accept…":
                  view.state==="negotiating"?"Attempting a direct connection (no relay)…":"Transferring over the direct channel…"}</Text>
                {progress&&<>
                  <Progress size="sm" colorScheme="brand" value={progress.percent} aria-label="Direct file progress"/>
                  <Text fontSize="xs">{bytes(progress.bytes)} / {bytes(progress.total)}. {progress.label}</Text>
                </>}
                <Button size="sm" variant="outline" isDisabled={busy} onClick={()=>cancel("leave")}>Cancel transfer</Button>
              </VStack>
            )}
            {!unsupported&&view.state==="received"&&view.transfer&&(
              <VStack align="stretch" spacing={2}>
                <Text fontSize="sm" fontWeight="semibold">File integrity verified</Text>
                <Text fontSize="sm" overflowWrap="anywhere">{view.transfer.name} · {bytes(view.transfer.size)}</Text>
                <Text fontSize="xs" color="ink.muted">The file is in temporary memory. Save explicitly or close to release it. Its contents will not open or preview automatically.</Text>
                <HStack wrap="wrap" justify="flex-end">
                  <Button size="sm" variant="ghost" onClick={close}>Discard file</Button>
                  <Button size="sm" colorScheme="brand" onClick={save} isDisabled={requested}>Save verified file</Button>
                </HStack>
              </VStack>
            )}
            {!unsupported&&["sent","failed","cancelled","busy-elsewhere","closed"].includes(view.state)&&!requested&&(
              <Text role="status" fontSize="sm">{view.state==="sent"?"Recipient acknowledged verified bytes. Disk save is not confirmed.":
                view.state==="cancelled"?"The local transfer was cancelled.":view.state==="busy-elsewhere"?"A transfer already exists in a different tab or session. It cannot be resumed here.":
                view.state==="closed"?"The file is no longer available in this panel.":"Direct transfer stopped. Delivery is not confirmed; no retry or upload fallback was attempted."}</Text>
            )}
          </VStack>
        </ModalBody>
        <ModalFooter><Button ref={closeRef} size="sm" variant="ghost" onClick={close}>Close panel</Button></ModalFooter>
      </ModalContent>
    </Modal>
  );
}
