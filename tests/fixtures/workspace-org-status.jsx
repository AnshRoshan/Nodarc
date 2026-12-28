// Synthetic read-only workspace fixture. The real getOrg uses these HTTP responses.
import React from "react";
import { createRoot } from "react-dom/client";
import { ChakraProvider } from "@chakra-ui/react";
import WorkspaceApp from "../../src/WorkspaceApp";
import theme from "../../src/theme";

const me = { email: "member@example.invalid", name: "Fixture", role: "user", mfa: false };
const roots = createRoot(document.getElementById("root"));
const reads = [];
window.fixture = {
  reads,
  visit(orgId, initialWorkspaceId, email = me.email) {
    roots.render(<ChakraProvider theme={theme}>
      <WorkspaceApp me={{ ...me, email }} orgId={orgId} initialWorkspaceId={initialWorkspaceId} onLogout={() => {}} />
    </ChakraProvider>);
  },
  settle(i, status, name) {
    const group = { id: 10, org_id: 5, name, scope: "org", created_by: 1, member_count: 1 };
    const org = { org: name ? { id: 5, name, slug: "org" } : null, groups: name ? [group] : [],
      workspaces: [], members: name ? [{ ...me, id: 1 }] : [], isOwner: false };
    reads[i].resolve(new Response(JSON.stringify(status === 200 ? org : { error: "private fixture detail" }), { status }));
  },
};
window.fetch = (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url, location.href);
  if (url.pathname === "/api/org" && (!init?.method || init.method === "GET")) {
    return new Promise(resolve => reads.push({ resolve, search: url.search }));
  }
  return Promise.resolve(new Response("{}", { status: 404 }));
};
