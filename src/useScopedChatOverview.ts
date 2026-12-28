import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import useLocalStorageState from "use-local-storage-state";

import type { ChatOverview } from "./api";
import { chatAccessLost } from "./chatSessionScope";
import {
  applyReadMarkers,
  chatReadStorageKey,
  chatOverviewRosterKey,
  projectChatOverview,
  ReadMarkers,
  seedReadMarkers,
} from "./chatOverviewScope";

type FetchOverview = (
  groupId: number | null,
  orgId: number | undefined,
  read: ReadMarkers,
) => Promise<ChatOverview>;

export function useScopedChatOverview(
  viewer: string,
  org: number | null,
  requestOrg: number | undefined,
  fetchOverview: FetchOverview,
  groups: readonly { id: number; org_id: number }[],
  members: readonly { id: number }[],
) {
  // A new scope gets a new object even on A -> B -> A. Comparing values alone
  // would let a late response from the first A populate the second visit.
  const scope = useMemo(
    () => ({ viewer, org, requestOrg }),
    [viewer, org, requestOrg],
  );
  const rosterKey = chatOverviewRosterKey(org, groups, members);
  const requestScope = useMemo(() => {
    const [groupIds, peerIds] = JSON.parse(rosterKey) as [number[], number[]];
    return { identity: scope, groups: new Set(groupIds), peers: new Set(peerIds) };
  }, [scope, rosterKey]);
  const storageKey = chatReadStorageKey(viewer, org);
  const [read, setRead] = useLocalStorageState<ReadMarkers>(storageKey, {
    defaultValue: {},
  });
  const readRef = useRef(read);
  readRef.current = read;
  const current = useRef<typeof requestScope | null>(null);
  const seededScope = useRef<typeof scope | null>(null);
  const [result, setResult] = useState<{
    scope: typeof scope;
    data: ChatOverview;
  } | null>(null);

  useLayoutEffect(() => {
    current.current = requestScope;
    // Retain unaffected conversations, but permanently drop departed ones so
    // an A -> B -> A roster change can't resurrect old previews while loading.
    setResult(prev => {
      if (!prev || prev.scope !== scope) return null;
      const data = projectChatOverview(prev.data, requestScope.groups, requestScope.peers);
      return data === prev.data ? prev : { scope, data };
    });
    return () => {
      current.current = null;
    };
  }, [scope, requestScope]);

  useEffect(() => {
    if (scope.org == null) return;
    let stopped = false;
    let started = 0;
    let applied = 0;
    const poll = async () => {
      if (stopped || current.current !== requestScope) return;
      const id = ++started;
      try {
        // The org-wide summaries carry stable group IDs. Do not fetch a
        // duplicate selected-group summary or restart on group selection.
        const raw = await fetchOverview(
          null,
          scope.requestOrg,
          readRef.current,
        );
        if (stopped || current.current !== requestScope || id <= applied) return;
        applied = id;
        const data = projectChatOverview(raw, requestScope.groups, requestScope.peers);
        if (seededScope.current !== scope) {
          seededScope.current = scope;
          setRead((prev) => seedReadMarkers(data, prev));
        }
        setResult(prev => {
          if (current.current !== requestScope || id !== applied) return prev;
          return prev?.scope === scope && JSON.stringify(prev.data) === JSON.stringify(data)
            ? prev : { scope, data };
        });
      } catch (error) {
        if (chatAccessLost(error) && !stopped && current.current === requestScope && id > applied) {
          applied = id;
          setResult(prev => current.current === requestScope && id === applied ? null : prev);
        }
        // Preserve a scoped snapshot on transient failure, never on access loss.
      }
    };
    void poll();
    const timer = window.setInterval(poll, 5000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [scope, requestScope, fetchOverview, setRead]);

  const overview = useMemo(
    () =>
      result?.scope === scope ? applyReadMarkers(projectChatOverview(result.data, requestScope.groups, requestScope.peers), read) : null,
    [result, scope, requestScope, read],
  );
  return { overview, read, setRead, readRef, scope, storageKey };
}
