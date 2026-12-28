// Local synthetic workspace. Only the file-list response is deferred.
import React from "react";
import { createRoot } from "react-dom/client";
import { ChakraProvider } from "@chakra-ui/react";
import WorkspaceApp from "../../src/WorkspaceApp";
import theme from "../../src/theme";

const me = { id: 1, email: "fixture@example.invalid", role: "user", name: "Fixture", mfa: false };
const group = { id: 8, org_id: 5, name: "Team", scope: "org", created_by: 1 };
const workspaces = ["alpha", "bravo"].map((slug, i) => ({ id: i + 1, slug, name: slug, group_id: 8, created_by: 1 }));
const org = { org: { id: 5, name: "Organization", slug: "org" }, groups: [group],
  workspaces, members: [me], isOwner: false };
const pending = [], writes = [], polls = new Map();
let timer = -1;
const interval = window.setInterval.bind(window), clear = window.clearInterval.bind(window);
window.setInterval = (callback, ms, ...args) => {
  if (ms !== 5000) return interval(callback, ms, ...args);
  const id = timer--; polls.set(id, () => callback(...args)); return id;
};
window.clearInterval = id => { if (!polls.delete(id)) clear(id); };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
window.fetch = async (input, init = {}) => {
  const pathname = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
  if (pathname === "/api/org") return json(org);
  const ws = /^\/api\/workspaces\/(\d+)$/.exec(pathname);
  if (ws && !init.method) return new Promise((resolve, reject) => {
    pending.push({ ws: Number(ws[1]), resolve, reject, cache: init.cache });
  });
  if (/^\/api\/files\/\d+\/raw$/.test(pathname)) {
    window.fixture.rawReads++;
    return new Response("Synthetic preview, not a real file.");
  }
  if (init.method && init.method !== "GET") writes.push(pathname);
  return json({}, 404);
};
window.fixture = {
  pending, writes, rawReads: 0,
  poll: () => [...polls.values()].forEach(fn => fn()),
  visit: slug => { history.pushState({}, "", "/" + slug); dispatchEvent(new PopStateEvent("popstate")); },
  settle(i, status, path = "notes.txt") {
    const { ws, resolve, reject } = pending[i];
    if (status === 0) return reject(new TypeError("offline"));
    resolve(json(status === 200 ? {
      workspace: workspaces[ws - 1], files: path ? [{ id: 10 * ws, workspace_id: ws, doc_id: "abc" + ws,
        kind: "text", mime: null, path, size: 800000 }] : [],
    } : { error: "private error detail" }, status));
  },
};
createRoot(document.getElementById("root")).render(<ChakraProvider theme={theme}>
  <WorkspaceApp me={me} onLogout={() => {}} />
</ChakraProvider>);
