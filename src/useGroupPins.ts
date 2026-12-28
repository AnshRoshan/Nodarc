import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { encFetch } from "./crypto";
import { changeGroupPin, GroupPins, GroupPinScope, PinIntent, PinsTransport, PinsUnavailable, positiveId, readGroupPins } from "./groupPinsClient";

const browserTransport: PinsTransport = {
  read: async (path, options) => {
    const res = await fetch(path, { ...options, cache:"no-store", credentials:"same-origin", redirect:"error" });
    if (!res.ok) throw Object.assign(new Error("Pinned messages are unavailable."), {status:res.status});
    return res.json();
  },
  pins: (path, options) => encFetch(path, options),
};

type Visit = {scope: GroupPinScope | null};
type State = {
  visit: Visit; open: boolean; snapshot: GroupPins | null; loading: boolean;
  busy: boolean; intent: PinIntent | null; notice: string;
};

export function useGroupPins(
  scope: GroupPinScope | null,
  enabled: boolean,
  messageIds: ReadonlySet<number>,
  onDenied: () => void,
  beforeOpen: () => void,
  transport: PinsTransport = browserTransport,
) {
  const visit = useMemo<Visit>(()=>({scope: enabled ? scope : null}), [
    enabled, scope?.groupId, scope?.orgId, scope?.groupScope, scope?.actorEmail, scope?.actorRole, scope?.actorId,
  ]);
  const [raw,setRaw] = useState<State | null>(null);
  const blank = useMemo<State>(()=>({visit,open:false,snapshot:null,loading:false,busy:false,intent:null,notice:""}),[visit]);
  const state = raw?.visit===visit ? raw : blank;
  const current = useRef<{visit:Visit; controller:AbortController; generation:number; busy:boolean} | null>(null);
  const ids = useRef(messageIds); ids.current=messageIds;
  const live = useRef(state);live.current=state;
  const denied = useRef(onDenied);denied.current=onDenied;
  const opening = useRef(beforeOpen);opening.current=beforeOpen;
  const update = useCallback((change: Partial<State>)=>{
    setRaw(prev=>({...((prev?.visit===visit)?prev:blank),...change}));
  },[visit,blank]);

  useLayoutEffect(()=>{
    if (!visit.scope) return;
    current.current={visit,controller:new AbortController(),generation:0,busy:false};
    return ()=>{
      if (current.current?.visit===visit) {
        current.current.controller.abort();
        current.current=null;
      }
    };
  },[visit]);

  const refresh=useCallback(async (allowBusy=false)=>{
    const session=current.current;
    if (!visit.scope || !session || session.visit!==visit || (session.busy&&!allowBusy)) return;
    const n=++session.generation,signal=session.controller.signal;
    const valid=()=>current.current===session && session.generation===n && !signal.aborted;
    update({snapshot:null,loading:true});
    if (document.hidden) {update({loading:false});return;}
    try {
      const snapshot=await readGroupPins(visit.scope,signal,transport);
      if(valid())update({snapshot,loading:false});
    } catch(error) {
      if(!valid())return;
      update({snapshot:null,loading:false,notice:"Could not verify pinned messages. Refresh to check again.",intent:null});
      if(error instanceof PinsUnavailable) denied.current();
    }
  },[visit,transport,update]);

  useEffect(()=>{
    if(!visit.scope)return;
    void refresh();
    const onVisibility=()=>{
      if(document.hidden){
        const session=current.current;
        if(session){session.generation++;session.controller.abort();}
        current.current=null;
        update({snapshot:null,open:false,intent:null,loading:false,busy:false,notice:""});
      }else{
        current.current={visit,controller:new AbortController(),generation:0,busy:false};
        void refresh();
      }
    };
    document.addEventListener("visibilitychange",onVisibility);
    return ()=>document.removeEventListener("visibilitychange",onVisibility);
  },[visit,refresh,update]);

  useEffect(()=>{
    if(!state.open||!visit.scope)return;
    const timer=window.setInterval(()=>{if(!live.current.intent)void refresh();},30000);
    return ()=>window.clearInterval(timer);
  },[state.open,visit,refresh]);

  function open() {
    if(!visit.scope||!current.current||document.hidden)return;
    opening.current();
    update({open:true,notice:""});
    void refresh();
  }
  function close() {
    if(current.current?.busy)return;
    update({open:false,intent:null,notice:""});
  }
  function choose(messageId:number, source:"message"|"pin") {
    const snapshot=live.current.snapshot;
    if(!visit.scope||!snapshot?.canManage||current.current?.busy||!positiveId(messageId))return;
    const pinned=snapshot.pins.some(p=>p.messageId===messageId);
    if(source==="message" ? !ids.current.has(messageId) : !pinned)return;
    opening.current();
    update({open:true,intent:{messageId,pin:!pinned},notice:""});
  }
  function cancel() {
    if(!current.current?.busy)update({intent:null});
  }
  async function confirm() {
    const session=current.current, intent=live.current.intent;
    if(!session||session.visit!==visit||!visit.scope||!intent||session.busy||document.hidden)return;
    session.busy=true;session.generation++;
    const signal=session.controller.signal;
    const valid=()=>current.current===session&&!signal.aborted&&!document.hidden;
    const admitted=()=>valid()&&(!intent.pin||ids.current.has(intent.messageId));
    update({busy:true,notice:""});
    try {
      if(!admitted())throw new Error("That message is no longer in this conversation.");
      const result=await changeGroupPin(visit.scope,intent,signal,transport,admitted);
      if(!valid())return;
      update({intent:null,notice:result==="changed"?(intent.pin?"Message pinned.":"Pin removed."):"Already up to date."});
    }catch(error){
      if(!valid())return;
      update({intent:null,notice:error instanceof PinsUnavailable?"Pinned messages are unavailable.":"The pin change could not be confirmed. Checking the current list."});
      if(error instanceof PinsUnavailable)denied.current();
    }finally{
      if(valid()){
        await refresh(true);
        if(valid()){session.busy=false;update({busy:false});}
      }
    }
  }

  return {state,available:visit.scope!==null,open,close,choose,cancel,confirm,refresh:()=>void refresh()};
}

export type GroupPinControls = ReturnType<typeof useGroupPins>;
