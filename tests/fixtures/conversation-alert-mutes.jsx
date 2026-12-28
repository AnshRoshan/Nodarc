// Synthetic authorization, browser alerts and data for the mounted mute fixture.
import React,{useState} from "react";
import { createRoot } from "react-dom/client";
import { ChakraProvider } from "@chakra-ui/react";
import WorkspaceApp from "../../src/WorkspaceApp";
import theme from "../../src/theme";

let me = { id: 1, email: "navigation-member@example.invalid", role: "user", name: "Fixture Member", mfa: false };
const peer = { id: 2, email: "navigation-peer@example.invalid", role: "user", name: "Peer Example" };
const groups = [
  { id: 10, org_id: 5, name: "North space", scope: "group", created_by: 1, member_count: 2 },
  { id: 20, org_id: 5, name: "South space", scope: "group", created_by: 1, member_count: 2 },
  { id: 30, org_id: 5, name: "Entire Test Organization", scope: "org", created_by: 1 },
  { id: 40, org_id: 5, name: "Personal", scope: "personal", created_by: 1 },
];
const workspaces = [
  { id: 101, group_id: 10, name: "Quarterly Plan", slug: "north-quarterly-plan", created_by: 1 },
  { id: 102, group_id: 10, name: "North Research", slug: "north-research", created_by: 1 },
  { id: 201, group_id: 20, name: "Quarterly Plan", slug: "south-quarterly-plan", created_by: 1 },
  { id: 202, group_id: 20, name: "South Research", slug: "south-research", created_by: 1 },
  { id: 301, group_id: 30, name: "Shared Documents", slug: "org-documents", created_by: 1 },
];
const org = { org: { id: 5, name: "Example Organization", slug: "example-org" }, groups,
  workspaces, members: [me, peer], isOwner: false };
const reads = [], sends = [], timers = new Map();
const groupSummary=(g)=>({group_id:g.id,name:g.name,scope:g.scope,last_id:g.id*100,unread:0,body:"Seed "+g.name,last_sender:2,at:1700000000});
const dmSummary={peer_id:2,last_id:3000,unread:0,body:"Seed peer",last_sender:2,at:1700000000};
const summaries=new Map([...groups.map(g=>["g:"+g.id,groupSummary(g)]),["dm:2",dmSummary]]);
const hiddenGroups=new Set(), groupDetailDenied=new Set();
let focused=true, soundStarts=0, permissionRequests=0;
const desktop=[];
document.hasFocus=()=>focused;
window.AudioContext=class {
  currentTime=0; destination={};
  createOscillator(){return {frequency:{value:0},connect(){},start(){soundStarts++},stop(){}};}
  createGain(){return {gain:{setValueAtTime(){},linearRampToValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){}};}
};
// No actual OS notification, audio device or browser permission is used.
window.Notification=class {
  static permission="granted";
  static async requestPermission(){permissionRequests++;return "granted";}
  constructor(title,options){this.entry={title,options,closed:false};desktop.push(this.entry);}
  close(){this.entry.closed=true;this.onclose?.();}
};
localStorage.setItem('cortex-desktop-alert-opt-in-v1:cortex-chat-read-v2:'+JSON.stringify(["user:1",5]),"true");

let timer = -1;
const interval = window.setInterval.bind(window), clear = window.clearInterval.bind(window);
window.setInterval = (callback, ms, ...args) => {
  if (ms !== 2500 && ms !== 5000) return interval(callback, ms, ...args);
  const id = timer--; timers.set(id, {ms, run:()=>callback(...args)}); return id;
};
window.clearInterval = id => { if (!timers.delete(id)) clear(id); };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
function thread(id, prefix="") {
  return { messages: [{ id: id*100, body: prefix + (id === 2 ? "Peer fixture message" : "Group fixture message " + id),
    author: peer.name, email: peer.email, created_at: 1700000000 }], typing: [] };
}
window.fetch = async (input, init = {}) => {
  const u = new URL(typeof input === "string" ? input : input.url, location.href);
  const { pathname: p, searchParams: q } = u;
  const method = init.method ?? "GET";
  reads.push([method, p, u.search]);
  if (p === "/api/org") return json(org);
  if (p === "/api/me") return json(me);
  const gp = /^\/api\/groups\/(\d+)(\/pins)?$/.exec(p);
  if (gp && method === "GET") {
    if (!gp[2] && groupDetailDenied.has(+gp[1])) return json({},403);
    const group = groups.find(g => g.id === +gp[1]);
    return !group ? json({}, 404) : gp[2] ? json({limit:20,can_manage:true,pins:[]})
      : json({ group, member_ids:[1,2], workspaces:workspaces.filter(w => w.group_id===group.id) });
  }
  const wp = /^\/api\/workspaces\/(\d+)$/.exec(p);
  if (wp && method === "GET") {
    const w = workspaces.find(w => w.id === +wp[1]);
    return !w ? json({}, 404) : json({ workspace: w, files: [{ id: w.id*10, workspace_id: w.id,
      doc_id: "a".repeat(24)+String(w.id).padStart(8,"0"), kind: "text", mime: null,
      path: w.slug + ".txt", size: 16 }] });
  }
  if (p === "/api/chat" || p === "/api/dm") {
    const id = +(q.get("group_id") ?? q.get("with"));
    if (method !== "GET") { sends.push([method,p,id]); return json({ok:true}); }
    return json(thread(id));
  }
  if (p === "/api/presence") return json({ presence: [] });
  if (p === "/api/chat/overview") return json({
    gs:null,gss:[...summaries].filter(([k,v])=>k.startsWith("g:")&&!hiddenGroups.has(v.group_id)).map(([,v])=>v),
    dms:[...summaries].filter(([k])=>k.startsWith("dm:")).map(([,v])=>v)
  });
  return json({}, 404);
};
window.qaFixture = {
  reads, sends, logoutCount:0,
  pollOverview: () => [...timers.values()].filter(t=>t.ms===5000).forEach(t=>t.run()),
  update(key,body,unread){const before=summaries.get(key);summaries.set(key,{...before,last_id:before.last_id+1,body,unread});},
  hideGroup(id,on){if(on)hiddenGroups.add(id);else hiddenGroups.delete(id);},
  denyDetail(id,on){if(on)groupDetailDenied.add(id);else groupDetailDenied.delete(id);},
  setFocused(value){focused=value;},
  alerts:()=>({soundStarts,desktop:desktop.map(x=>({...x})),permissionRequests}),
};
function App(){
  const [account,setAccount]=useState(me);
  window.qaFixture.switchAccount=()=>{
    me={...me,email:"other-fixture@example.invalid",name:"Other fixture"};
    org.members=[me,peer];
    setAccount(me);
  };
  return <WorkspaceApp me={account} onLogout={()=>window.qaFixture.logoutCount++}/>;
}
createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}><App/></ChakraProvider>);
