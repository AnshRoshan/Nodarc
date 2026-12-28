// Synthetic authorization and data for the mounted navigation fixture.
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
const reads = [], sends = [], held = [], denied = new Set(), timers = new Map();
let timer = -1, hold = null;
const interval = window.setInterval.bind(window), clear = window.clearInterval.bind(window);
window.setInterval = (callback, ms, ...args) => {
  if (ms !== 2500) return interval(callback, ms, ...args);
  const id = timer--; timers.set(id, () => callback(...args)); return id;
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
    if (hold === id) {
      hold = null;
      return new Promise(resolve => held.push({ id, resolve }));
    }
    return denied.has(id) ? json({ error: "Fixture denied." }, 403) : json(thread(id));
  }
  if (p === "/api/presence") return json({ presence: [] });
  if (p === "/api/chat/overview") return json({ gs:null, gss:[], dms:[] });
  return json({}, 404);
};
window.qaFixture = {
  reads, sends, held,
  poll: () => [...timers.values()].forEach(fn => fn()),
  setHold(id) { hold = id; },
  settle(index, status = 200) {
    const {id, resolve} = held[index];
    resolve(status === 200 ? json(thread(id, "Late stale ")) : json({error:"Fixture denied."}, status));
  },
  setDenied(id, on) { if(on) denied.add(id); else denied.delete(id); },
};
createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}>
  <WorkspaceApp me={me} onLogout={() => {}} />
</ChakraProvider>);
