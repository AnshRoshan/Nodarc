import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getViewedCount, getViewedPreference, reportViewed } from "./chatViewedClient";
import { FetchError } from "./crypto";
import { viewedPreferenceEvents } from "./viewedPreferenceEvents";
import { createViewedAttemptBudget, incomingViewedIds, ownViewedIds, viewedCountLabel, viewedIntersection, type ChatViewedCount, type ViewedRow } from "./chatViewedReceipts";

type Options = {
  scopeKey: string | null;
  groupId: number | null;
  authorized: boolean;
  reportingSurface: boolean;
  viewerEmail: string;
  liveIncoming: readonly ViewedRow[];
  timeline: readonly ViewedRow[];
  scrollRef: { readonly current: HTMLDivElement | null };
  active: { readonly current: boolean };
};
type Preference = { key: string; enabled: boolean; available: boolean };
type CountState = { key: string; messageId: number; label: string; pending: boolean; count?: ChatViewedCount };
const DWELL_MS = 500;
const COUNT_COOLDOWN_MS = 4000;

/** Mounted only inside the existing keyed ChatSession. No browser storage,
 * background polling, historical replay, or unread-derived receipt IDs. */
export function useViewedReceipts(opts: Options) {
  const { scopeKey, groupId, authorized, reportingSurface, viewerEmail, liveIncoming, timeline, scrollRef, active } = opts;
  const incoming = useMemo(() => incomingViewedIds(liveIncoming, viewerEmail), [liveIncoming, viewerEmail]);
  const own = useMemo(() => ownViewedIds(timeline, viewerEmail), [timeline, viewerEmail]);
  const live = useRef({opts, incoming, own});
  useLayoutEffect(() => { live.current = {opts, incoming, own}; });
  const [preference, setPreference] = useState<Preference | null>(null);
  const [blockedKey, setBlockedKey] = useState<string | null>(null);
  const [countState, setCountState] = useState<CountState | null>(null);
  const countRequest = useRef<AbortController | null>(null);
  const lastCount = useRef<{id:number;at:number} | null>(null);
  const budget = useRef({key:scopeKey, attempts:createViewedAttemptBudget()});
  const schedule = useRef<(() => void) | null>(null);
  const pauseReporting = useRef<(() => void) | null>(null);
  const confirmedConsent = useRef<Preference | null>(null);
  const blockedScope = useRef<string | null>(null);
  const current = (key: string, id: number) => live.current.opts.scopeKey === key &&
    live.current.opts.groupId === id && live.current.opts.authorized && live.current.opts.active.current;
  const eligible = scopeKey != null && groupId != null && authorized;
  const canQuery = eligible && preference?.key === scopeKey && blockedKey !== scopeKey;
  const block = (key: string) => {
    blockedScope.current = key;
    pauseReporting.current?.();
    setBlockedKey(key);
  };

  // Admission and consent are fetched anew for this conversation; a failed or
  // unknown preference is never treated as enabled. Not a recurring poll.
  useLayoutEffect(() => {
    budget.current = {key:scopeKey,attempts:createViewedAttemptBudget()};
    blockedScope.current = null;
    setBlockedKey(null);
    let preferenceRequest: AbortController | null = null;
    const events = viewedPreferenceEvents();
    const clearConsent = () => {
      // Invalidation is synchronous, including while React's render is pending.
      confirmedConsent.current = null;
      pauseReporting.current?.();
      preferenceRequest?.abort(); preferenceRequest = null;
      countRequest.current?.abort(); countRequest.current = null; lastCount.current = null;
    };
    const invalidate = () => {
      clearConsent();
      setPreference(null); setCountState(null);
    };
    const refresh = () => {
      invalidate();
      if (!scopeKey || groupId == null || !authorized || events.isPending() ||
          blockedScope.current === scopeKey || !current(scopeKey,groupId)) return;
      const controller = new AbortController(); preferenceRequest = controller;
      void getViewedPreference(controller.signal).then(result => {
        if (!controller.signal.aborted && preferenceRequest === controller &&
            current(scopeKey,groupId) && !events.isPending() && blockedScope.current !== scopeKey) {
          const next = {key:scopeKey,...result};
          confirmedConsent.current = next; setPreference(next);
        }
      }).catch(() => { /* Unknown is deliberately not opted in. */ })
        .finally(() => { if (preferenceRequest === controller) preferenceRequest = null; });
    };
    const unsubscribe = events.subscribe(invalidate,refresh);
    refresh();
    return () => { unsubscribe(); clearConsent(); };
  }, [scopeKey, groupId, authorized]);

  const reporting = canQuery && preference?.available === true && preference.enabled && reportingSurface;
  useLayoutEffect(() => {
    if (!reporting || !scopeKey || groupId == null) return;
    const pane = scrollRef.current;
    if (!pane) return;
    let timer: number | undefined;
    let request: AbortController | null = null;
    let closed = false, failed = false;
    const allowed = () => !closed && !failed && current(scopeKey, groupId) &&
      blockedScope.current !== scopeKey && confirmedConsent.current?.key === scopeKey &&
      confirmedConsent.current.available && confirmedConsent.current.enabled &&
      live.current.opts.reportingSurface && !document.hidden && document.hasFocus();
    const clear = () => { window.clearTimeout(timer); timer = undefined; };
    const visible = () => {
      if (!allowed() || !pane.isConnected) return new Set<number>();
      const viewport = window.visualViewport;
      const bounds = viewport
        ? {top:viewport.offsetTop,left:viewport.offsetLeft,bottom:viewport.offsetTop+viewport.height,right:viewport.offsetLeft+viewport.width}
        : {top:0,left:0,bottom:window.innerHeight,right:window.innerWidth};
      const paneRect = pane.getBoundingClientRect(), ids = new Set<number>();
      for (const row of Array.from(pane.querySelectorAll<HTMLElement>("[data-chat-row]"))) {
        const raw = row.dataset.chatRow;
        const id = Number(raw);
        if (String(id) !== raw || !live.current.incoming.has(id) || !budget.current.attempts.available(id)) continue;
        const rect = viewedIntersection(row.getBoundingClientRect(), paneRect, bounds);
        if (!rect) continue;
        // A modal or another surface covering the row is not a view. The
        // central visible point must actually hit this row or a descendant.
        const hit = document.elementFromPoint((rect.left+rect.right)/2,(rect.top+rect.bottom)/2);
        if (hit && row.contains(hit)) ids.add(id);
      }
      return ids;
    };
    const scan = () => {
      clear();
      if (!allowed() || request) return;
      const before = visible();
      if (!before.size) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        if (!allowed() || request || budget.current.key !== scopeKey) return;
        const after = visible();
        const ids = budget.current.attempts.take(Array.from(before).filter(id => after.has(id)), live.current.incoming);
        if (!ids.length) return;
        const controller = new AbortController();
        request = controller;
        let acknowledged = false;
        void reportViewed(groupId, ids, controller.signal).then(() => {
          acknowledged = true;
        }).catch(() => {
          // Do not retry uncertain IDs or produce repeated failed writes. A
          // non-aborted refusal stops reporting for this mounted scope.
          if (!controller.signal.aborted && !closed && current(scopeKey,groupId)) {
            failed = true; block(scopeKey);
          }
        }).finally(() => {
          if (request !== controller) return;
          request = null;
          // Visibility may have changed during this write. Start a fresh dwell
          // only after a confirmed ACK; do not queue or replay previous rows.
          if (acknowledged && !controller.signal.aborted && allowed()) scan();
        });
      }, DWELL_MS);
    };
    const pause = () => { clear(); request?.abort(); request = null; };
    const visibility = () => { if (!allowed()) pause(); else scan(); };
    schedule.current = scan; pauseReporting.current = pause;
    pane.addEventListener("scroll",scan,{passive:true});
    window.addEventListener("resize",scan);
    window.visualViewport?.addEventListener("resize",scan);
    document.addEventListener("visibilitychange",visibility);
    window.addEventListener("focus",visibility);
    window.addEventListener("blur",pause);
    window.addEventListener("pagehide",pause);
    scan();
    return () => {
      closed = true; pause();
      if (schedule.current === scan) schedule.current = null;
      if (pauseReporting.current === pause) pauseReporting.current = null;
      pane.removeEventListener("scroll",scan);
      window.removeEventListener("resize",scan);
      window.visualViewport?.removeEventListener("resize",scan);
      document.removeEventListener("visibilitychange",visibility);
      window.removeEventListener("focus",visibility);
      window.removeEventListener("blur",pause);
      window.removeEventListener("pagehide",pause);
    };
  }, [reporting, scopeKey, groupId, scrollRef]);
  // A fresh server-rendered snapshot may reveal a new row; do not accumulate
  // history when a view was hidden and never infer from a local unread marker.
  useLayoutEffect(() => { schedule.current?.(); }, [incoming]);

  const requestCount = useCallback((messageId: number) => {
    if (!canQuery || !scopeKey || groupId == null || confirmedConsent.current?.key !== scopeKey ||
        blockedScope.current === scopeKey || !current(scopeKey,groupId) ||
        document.hidden || !document.hasFocus() || !live.current.own.has(messageId) ||
        countRequest.current || (lastCount.current?.id === messageId && Date.now() < lastCount.current.at + COUNT_COOLDOWN_MS)) return;
    const controller = new AbortController(); countRequest.current = controller;
    lastCount.current = {id:messageId,at:Date.now()};
    const valid = () => !controller.signal.aborted && current(scopeKey,groupId) &&
      live.current.own.has(messageId) && countRequest.current === controller;
    setCountState({key:scopeKey,messageId,label:"Checking shared views…",pending:true});
    void getViewedCount(groupId,messageId,controller.signal).then(count => {
      if (valid()) setCountState({key:scopeKey,messageId,label:viewedCountLabel(count)+" · snapshot",pending:false,count});
    }).catch(error => {
      if (!valid()) return;
      setCountState({key:scopeKey,messageId,label:"Shared view count unavailable",pending:false});
      if (error instanceof FetchError && [401,403,404].includes(error.status)) block(scopeKey);
    }).finally(() => { if (countRequest.current === controller) countRequest.current = null; });
  }, [canQuery, scopeKey, groupId]);
  return { canQuery, requestCount, countFor: (id: number, edited = false) => {
    if (!eligible || !own.has(id) || !countState || countState.key !== scopeKey || countState.messageId !== id ||
        (!canQuery && countState.label !== "Shared view count unavailable")) return null;
    // An edit can arrive after the count snapshot, so use the current row's
    // edit state rather than the state captured when the count was requested.
    return countState.count ? {...countState,label:viewedCountLabel(countState.count,edited)+" · snapshot"} : countState;
  }};
}
