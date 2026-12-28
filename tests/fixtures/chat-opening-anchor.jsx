// Synthetic authorization, read markers and data for the mounted opening anchor fixture.
import React from "react";
import { createRoot } from "react-dom/client";
import { ChakraProvider } from "@chakra-ui/react";
import WorkspaceApp from "../../src/WorkspaceApp";
import theme from "../../src/theme";

const me = { id: 1, email: "navigation-member@example.invalid", role: "user", name: "Fixture Member", mfa: false };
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
const readKey="cortex-chat-read-v2:"+JSON.stringify(["user:1",5]);
// The North and DM markers predate opening this visit. South deliberately
// has no prior marker, while the org-wide summary is deliberately stale.
localStorage.setItem(readKey,JSON.stringify({"g:10":1000,"g:30":3000,"dm:2":3000}));
document.hasFocus=()=>true;
let timer = -1, removed=false;
const row=(id,own=false)=>({id,body:`Fixture message ${id}`,
  author:own?me.name:peer.name,email:own?me.email:peer.email,created_at:1700000000+id,reactions:[]});
const range=(a,b)=>Array.from({length:b-a+1},(_,i)=>row(a+i,a+i===1001));
const groupSummary=(id,last_id,unread)=>({group_id:id,last_id,unread,last_sender:2,body:"Summary "+last_id,at:1700000000});
const overview={gs:null,gss:[groupSummary(10,1050,49),groupSummary(20,2010,10),
  groupSummary(30,3010,10),groupSummary(40,4000,0)],dms:[
    {peer_id:2,last_id:3005,unread:5,last_sender:2,body:"Summary 3005",at:1700000000}
  ]};

const interval = window.setInterval.bind(window), clear = window.clearInterval.bind(window);
window.setInterval = (callback, ms, ...args) => {
  if (ms !== 2500) return interval(callback, ms, ...args);
  const id = timer--; timers.set(id, () => callback(...args)); return id;
};
window.clearInterval = id => { if (!timers.delete(id)) clear(id); };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
function thread(id) {
  let messages=id===10?range(751,1050):id===20?range(2001,2010):id===30?range(3001,3009):
    id===2?range(3001,3005):[row(4000)];
  if (id===10&&removed)messages=messages.filter(m=>m.id!==1002).concat(row(1051));
  return {messages,typing:[]};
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
  if (p === "/api/chat/overview") return json(overview);
  if(p==="/api/chat-history/groups/10"&&method==="GET"&&q.get("before_id")==="751"&&q.get("limit")==="50"){
    return json({messages:range(701,750),has_more:false,next_before_id:null});
  }
  return json({}, 404);
};
window.qaFixture = {
  reads, sends, read:()=>JSON.parse(localStorage.getItem(readKey)||"{}"),
  poll: () => [...timers.values()].forEach(fn => fn()),
  removeAnchor(on) { removed=on; },
};
createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}>
  <WorkspaceApp me={me} onLogout={() => {}} />
</ChakraProvider>);
