import type { Me, Member } from "./api";
import type { DirectDmView } from "./directDmSignaling";
import type { DirectFileReceipt, DirectFileManifest } from "./directDmTransfer";

type Human = {id:number;email:string;role:string;name:string};
export type DirectDmPanelScope = {orgId:number;viewer:Human;peer:Human};

const positive = (v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>0;
const human = (role:string)=>role==="user"||role==="admin";
const HEX64 = /^[a-f0-9]{64}$/;
const LIMIT = 16 * 1024 * 1024;

// The roster is the authenticated workspace's already resolved org roster.
// The signaling endpoint independently rechecks both current accounts.
export function resolveDirectDmPanelScope(
  orgId: number | null, viewerKey:string, me:Me,
  roster:readonly Member[], target:{kind:"group"}|{kind:"dm";userId:number},
): DirectDmPanelScope | null {
  if(!positive(orgId)||!human(me.role)||target.kind!=="dm"||!positive(target.userId))return null;
  const viewer=roster.find(m=>m.email===me.email && m.role===me.role);
  const peer=roster.find(m=>m.id===target.userId);
  if(!viewer||!peer||!positive(viewer.id)||!human(peer.role)||
    viewerKey!==`user:${viewer.id}`||viewer.id===peer.id||viewer.email===peer.email)return null;
  return {orgId,viewer:{id:viewer.id,email:viewer.email,role:viewer.role,name:viewer.name},
    peer:{id:peer.id,email:peer.email,role:peer.role,name:peer.name}};
}

export function directDmPanelKey(scope:DirectDmPanelScope):string{
  return JSON.stringify([scope.orgId,scope.viewer.id,scope.viewer.email,scope.viewer.role,scope.peer.id,scope.peer.email,scope.peer.role]);
}

export function safeDirectSelection(value:{ name:string;size:number } | null): boolean {
  return !!value && typeof value.name==="string" && value.name.length>0 && value.name.length<=255 &&
    value.name.trim()===value.name && value.name!=="." && value.name!==".." &&
    !/[\/\\\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/.test(value.name) &&
    new TextEncoder().encode(value.name).length<=255 &&
    new TextDecoder("utf-8",{fatal:true}).decode(new TextEncoder().encode(value.name))===value.name &&
    positive(value.size)&&value.size<=LIMIT;
}

// Tie recipient consent to the precise currently displayed offer, not just
// a transfer state or a previous consent checkbox.
export function incomingConsentKey(view:DirectDmView, now=Date.now()): string | null {
  const offer=view.transfer;
  return view.state==="incoming" && offer?.state==="offered" && offer.role==="receiver" &&
    offer.expires_at*1000>now && safeDirectSelection(offer) && HEX64.test(offer.id) && HEX64.test(offer.sha256)
      ? JSON.stringify([offer.id,offer.name,offer.size,offer.sha256,offer.expires_at])
      : null;
}

export function verifiedReceipt(receipt:DirectFileReceipt | undefined, expected:DirectFileManifest): receipt is DirectFileReceipt {
  return !!receipt && safeDirectSelection(receipt) && HEX64.test(receipt.sha256) &&
    receipt.name===expected.name && receipt.size===expected.size && receipt.sha256===expected.sha256 &&
    receipt.blob instanceof Blob && receipt.blob.type==="application/octet-stream" && receipt.blob.size===expected.size;
}

export function directProgress(view:DirectDmView): {bytes:number;total:number;percent:number;label:string}|null {
  if(view.state!=="transferring"||!view.transfer||!positive(view.transfer.size)||view.transfer.size>LIMIT)return null;
  const total=view.transfer.size;
  const bytes=typeof view.progress==="number"&&Number.isFinite(view.progress)?Math.max(0,Math.min(total,Math.floor(view.progress))):0;
  return { bytes,total,percent: Math.floor(bytes/total*100),
    label:view.transfer.role==="sender"?"Queued locally; recipient verification is pending.":"Received; integrity verification is pending." };
}

// A page can enter BFCache or unload before visibilitychange. Do not rely on
// browser event ordering; both exits synchronously end the local panel.
export function bindDirectDmPanelExit(
  documentState: EventTarget & { readonly hidden: boolean },
  page: EventTarget,
  close: () => void,
): () => void {
  let ended = false;
  const exit = () => {
    if (ended) return;
    ended = true;
    close();
  };
  const visibility = () => { if (documentState.hidden) exit(); };
  documentState.addEventListener("visibilitychange", visibility);
  page.addEventListener("pagehide", exit);
  return () => {
    ended = true;
    documentState.removeEventListener("visibilitychange", visibility);
    page.removeEventListener("pagehide", exit);
  };
}
