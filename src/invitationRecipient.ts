// Closed signup: one capability for the manager-designated account. No
// session-cookie onboarding or automatic login, and no token in view state.
const PREFIX = "#invite=";
const TTL_MS = 24 * 60 * 60 * 1000;
const encoder = new TextEncoder();
const trim = (v: string) => v.replace(/^[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g, "");
const scalarText = (v: string) => !Array.from(v).some((c) => c.length === 1 && /[\ud800-\udfff]/.test(c));
const canonical = (v: unknown): v is string => typeof v === "string" && v.length === 64 && /^[0-9a-f]{64}$/.test(v);
function record(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Manager must intentionally choose private sharing of their freshly issued
 * token. Returns a local fragment only; never copies, opens, sends or logs it. */
export function invitationShareFragment(token: string, intent: "share-privately"): string | null {
  return intent === "share-privately" && canonical(token) ? PREFIX + token : null;
}
export function parseInvitationFragment(fragment: string): string | null {
  if (typeof fragment !== "string" || !fragment.startsWith(PREFIX)) return null;
  const token = fragment.slice(PREFIX.length);
  return canonical(token) ? token : null;
}
export type InvitationScope = {
  signal: AbortSignal;
  /** Exact current recipient page incarnation, including account/flow changes. */
  isCurrent: () => boolean;
};
type InvitationLocation = Pick<Location, "hash" | "pathname" | "search" | "protocol" | "hostname">;
type InvitationPage = { location: InvitationLocation; history: Pick<History, "replaceState"> };
type Preview = Readonly<{ username: string; org_name: string; expires_at: number }>;
type AcceptAction =
  | { action: "preview"; token: string }
  | { action: "redeem"; token: string; name: string; password: string };
type Request = (action: AcceptAction, signal: AbortSignal) => Promise<unknown>;
export type InvitationView = {
  state: "captured" | "previewing" | "previewed" | "error" | "unavailable" | "redeeming" |
    "created" | "rejected" | "uncertain" | "closed";
  preview?: Preview;
  username?: string;
  message?: string;
};
type RedeemResult =
  | { state: "created"; username: string; isCurrent: () => boolean }
  | { state: "not-started"; reason: "busy" | "stale" | "confirmation" | "invalid" }
  | { state: "rejected" | "uncertain"; message: string };

function currentScope(scope: InvitationScope): boolean {
  try { return !scope.signal.aborted && scope.isCurrent(); } catch { return false; }
}
function secureLocation(loc: InvitationLocation): boolean {
  return loc.protocol === "https:" || (loc.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(loc.hostname));
}
function parsePreview(value: unknown): Preview | null {
  if (!record(value) || Object.keys(value).length !== 3 ||
      typeof value.username !== "string" || !value.username || encoder.encode(value.username).length > 120 ||
      /[\x00-\x20\x7f-\x9f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/.test(value.username) ||
      !scalarText(value.username) || typeof value.org_name !== "string" || !trim(value.org_name) ||
      !scalarText(value.org_name) || typeof value.expires_at !== "number" ||
      !Number.isSafeInteger(value.expires_at) || value.expires_at <= Math.floor(Date.now() / 1000)) return null;
  return Object.freeze({ username: value.username, org_name: value.org_name, expires_at: value.expires_at });
}
export function admittedInvitationName(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const name = trim(raw);
  return name && encoder.encode(name).length <= 80 && !/[\x00-\x1f\x7f-\x9f]/.test(name) && scalarText(name) ? name : null;
}
export function validInvitationPassword(password: string): boolean {
  return typeof password === "string" && !!trim(password) && Array.from(password).length >= 12 &&
    encoder.encode(password).length <= 72 && !password.includes("\0") && scalarText(password);
}

/** Plain JSON is the invitation backend protocol (not the chat EPK format).
 * HTTPS enforced at fragment capture; no cookies, redirect forwarding,
 * session establishment, cache, referrer or token-bearing URL. */
export function invitationRequests(fetch: typeof globalThis.fetch): Request {
  return async (action, signal) => {
    if (!canonical(action.token) || signal.aborted ||
        (action.action === "preview" ? Object.keys(action).length !== 2 :
          action.action !== "redeem" || Object.keys(action).length !== 4 ||
          admittedInvitationName(action.name) !== action.name || !validInvitationPassword(action.password))) throw new Error("Invalid invitation request");
    const body = JSON.stringify(action);
    if (encoder.encode(body).length > 4096) throw new Error("Invalid invitation request");
    const response = await fetch("/api/accept-invitation", {
      method: "POST", mode: "same-origin", credentials: "omit", redirect: "error",
      cache: "no-store", referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json", "X-Cortex-Invite-Action": "1" },
      body, signal,
    });
    // Do not read/log raw error bodies that may contain submitted values.
    if (!response.ok) throw Object.assign(new Error("Invitation operation unavailable"), { status: response.status });
    return response.json();
  };
}

// Keep capability outside enumerable instance properties/view state. Strings
// cannot be securely zeroized in JavaScript; drop references as soon as possible.
const tokens = new WeakMap<InvitationRecipient, string>();
const uncertain = (): RedeemResult & { state: "uncertain" } => ({
  state: "uncertain", message: "Account creation was not confirmed. Try signing in normally with the username and password you chose before asking for another link. Do not submit again automatically.",
});
const unavailable: InvitationView = { state: "unavailable", message: "Invitation unavailable. Ask your administrator." };

/** Capture before rendering AuthGate/analytics or making ANY API request.
 * Remove the invitation fragment from the current history entry synchronously,
 * even when malformed. Only a root-path, query-free HTTPS/loopback link is
 * admitted; a failed scrub means no token/controller/request. */
export function captureInvitationRecipient(
  page: InvitationPage, scope: InvitationScope, request: Request,
  changed: (view: InvitationView) => void = () => {},
): InvitationRecipient | null {
  const loc = page.location;
  if (!loc.hash.startsWith(PREFIX)) return null;
  const token = parseInvitationFragment(loc.hash);
  const admitted = loc.pathname === "/" && !loc.search && secureLocation(loc);
  try { page.history.replaceState(null, "", "/"); }
  catch { return null; }
  if (loc.hash !== "" || loc.pathname !== "/" || loc.search !== "" ||
      !admitted || !token || !currentScope(scope)) return null;
  return new InvitationRecipient(scope, request, token, changed);
}

class InvitationRecipient {
  private scope: InvitationScope;
  private request: Request;
  private changed: (view: InvitationView) => void;
  private view: InvitationView = { state: "captured" };
  private pending: AbortController | undefined;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private deadline: number;
  private disposed = false;
  private revision = 0;

  constructor(scope: InvitationScope, request: Request, token: string, changed: (view: InvitationView) => void) {
    this.scope = { ...scope };
    this.request = request;
    this.changed = changed;
    this.deadline = performance.now() + TTL_MS;
    tokens.set(this, token);
    this.expiryTimer = setTimeout(this.expire, TTL_MS);
    scope.signal.addEventListener("abort", this.dispose, { once: true });
  }
  private active(): boolean { return !this.disposed && currentScope(this.scope); }
  get current(): InvitationView {
    if (!this.active()) {
      if (!this.disposed) this.dispose();
      return { state: "closed" };
    }
    return { ...this.view };
  }
  private publish(view: InvitationView) {
    this.view = view;
    try { this.changed(this.current); } catch { /* observer is not authority */ }
  }
  private clearCapability() {
    tokens.delete(this);
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
  }
  private expire = () => {
    if (!tokens.has(this) || this.view.state === "redeeming" || this.disposed) return;
    this.clearCapability();
    this.revision++;
    this.pending?.abort();
    this.pending = undefined;
    this.publish(unavailable);
  };
  private stillValid(): boolean {
    if (!this.active()) { this.dispose(); return false; }
    if (!tokens.has(this)) return false;
    if (performance.now() >= this.deadline || (this.view.preview && this.view.preview.expires_at * 1000 <= Date.now())) {
      this.expire();
      return false;
    }
    return true;
  }
  /** No server cancellation endpoint; an already-started creation may commit. */
  cancel = () => {
    this.revision++;
    const wasRedeeming = this.view.state === "redeeming";
    this.clearCapability();
    this.pending?.abort();
    this.pending = undefined;
    this.publish(wasRedeeming ? uncertain() : { state: "closed" });
  };
  dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    this.cancel();
    this.scope.signal.removeEventListener("abort", this.dispose);
  };
  private async run(action: AcceptAction, pending: AbortController): Promise<unknown> {
    let stop = () => {};
    const interrupted = new Promise<null>((resolve) => {
      stop = () => resolve(null);
      pending.signal.addEventListener("abort", stop, { once: true });
    });
    try {
      if (pending.signal.aborted) return null;
      return await Promise.race([this.request(action, pending.signal), interrupted]);
    } finally { pending.signal.removeEventListener("abort", stop); }
  }

  /** Explicit preview; safe read only. A transient failure can be retried
   * explicitly, never automatically. A link alone never creates an account. */
  async preview(): Promise<boolean> {
    if (!this.stillValid() || this.pending ||
        (this.view.state !== "captured" && this.view.state !== "error")) return false;
    const token = tokens.get(this);
    if (!token) return false;
    const pending = new AbortController();
    this.pending = pending;
    const revision = ++this.revision;
    const current = () => this.active() && this.revision === revision && !pending.signal.aborted;
    this.publish({ state: "previewing" });
    try {
      if (!current()) { if (!this.active()) this.dispose(); return false; }
      const value = await this.run({ action: "preview", token }, pending);
      if (!current()) { if (!this.active()) this.dispose(); return false; }
      if (!this.stillValid()) return false;
      const preview = parsePreview(value);
      if (!preview) { this.clearCapability(); this.publish(unavailable); return false; }
      this.deadline = Math.min(this.deadline, performance.now() + preview.expires_at * 1000 - Date.now());
      clearTimeout(this.expiryTimer);
      this.expiryTimer = setTimeout(this.expire, Math.max(0, this.deadline - performance.now()));
      this.publish({ state: "previewed", preview });
      return true;
    } catch (error) {
      if (!current()) { if (!this.active()) this.dispose(); return false; }
      const status = record(error) ? error.status : undefined;
      if (status === 400 || status === 401 || status === 403 || status === 404 || status === 410) {
        this.clearCapability(); this.publish(unavailable);
      } else this.publish({ state: "error", message: "Invitation could not be previewed. Try again." });
      return false;
    } finally {
      if (this.pending === pending) this.pending = undefined;
    }
  }

  /** Explicit confirmation of the exact reviewed username and organization.
   * The password exists only in the immediate call/body; never state/storage.
   * One dispatch consumes local capability even on an uncertain result. */
  async redeem(
    reviewed: Preview, name: string, password: string, confirmation: "confirm-invited-account",
  ): Promise<RedeemResult> {
    if (this.pending) return { state: "not-started", reason: "busy" };
    if (!this.stillValid() || this.view.state !== "previewed" || !this.view.preview) return { state: "not-started", reason: "stale" };
    if (confirmation !== "confirm-invited-account" || reviewed !== this.view.preview) return { state: "not-started", reason: "confirmation" };
    const admittedName = admittedInvitationName(name);
    if (!admittedName || !validInvitationPassword(password)) return { state: "not-started", reason: "invalid" };
    const token = tokens.get(this);
    if (!token) return { state: "not-started", reason: "stale" };
    const username = reviewed.username;
    const pending = new AbortController();
    this.pending = pending;
    const revision = ++this.revision;
    const isCurrent = () => this.active() && this.revision === revision && !pending.signal.aborted;
    const ambiguous = () => {
      const result = uncertain();
      if (isCurrent()) this.publish(result);
      else if (!this.active()) this.dispose();
      return result;
    };
    this.clearCapability(); // no later preview/redeem reuse, regardless of ACK
    this.publish({ state: "redeeming" });
    try {
      if (!isCurrent()) return { state: "not-started", reason: "stale" };
      const response = await this.run({ action: "redeem", token, name: admittedName, password }, pending);
      if (!isCurrent()) return ambiguous();
      if (!record(response) || Object.keys(response).length !== 2 || response.ok !== true || response.username !== username) return ambiguous();
      this.publish({ state: "created", username, message: "Account created. Sign in normally." });
      return { state: "created", username, isCurrent };
    } catch (error) {
      if (!isCurrent()) return ambiguous();
      const status = record(error) ? error.status : undefined;
      if (status === 400 || status === 401 || status === 403 || status === 404 || status === 410 || status === 413 || status === 429) {
        const result = { state: "rejected" as const, message: "Invitation could not be redeemed. Ask your administrator." };
        this.publish(result);
        return result;
      }
      return ambiguous();
    } finally {
      if (this.pending === pending) this.pending = undefined;
    }
  }
}

export type InvitationEntrySnapshot =
  | { kind: "workspace"; signIn: boolean }
  | { kind: "invitation"; view: InvitationView }
  | { kind: "blocked" };

/** Page-owned state (not React-owned): a StrictMode remount must not lose the
 * already-scrubbed capability, repeat a request or dispose an in-flight flow.
 * The initial capture happens once, before the application is imported. */
export function createInvitationEntry(page: InvitationPage, request: Request) {
  const lifetime = new AbortController();
  let active = true;
  let recipient: InvitationRecipient | null = null;
  let snapshot: InvitationEntrySnapshot = { kind: "workspace", signIn: false };
  const subscribers = new Set<() => void>();
  const cleanAddress = () =>
    page.location.pathname === "/" && page.location.search === "" && page.location.hash === "";
  const publish = (next: InvitationEntrySnapshot) => {
    snapshot = next;
    subscribers.forEach((changed) => changed());
  };
  const stop = () => {
    active = false;
    lifetime.abort();
    recipient?.dispose();
    recipient = null;
  };

  if (page.location.hash.startsWith(PREFIX)) {
    recipient = captureInvitationRecipient(page, {
      signal: lifetime.signal,
      isCurrent: () => active && cleanAddress(),
    }, request, (view) => {
      if (active) publish({ kind: "invitation", view });
    });
    snapshot = cleanAddress()
      ? { kind: "invitation", view: recipient?.current ?? unavailable }
      : { kind: "blocked" };
    if (!recipient) stop();
  } else stop();

  // On leaving the original page, any unconsumed invitation is unusable. Never
  // capture a replacement link into this already-running application. If a
  // fragment was restored (e.g. Back), scrub it again with an aborted scope.
  const scrubRestoredFragment = () => {
    if (page.location.hash.startsWith(PREFIX)) {
      captureInvitationRecipient(page, {
        signal: lifetime.signal, isCurrent: () => false,
      }, request);
    }
    return !page.location.hash.startsWith(PREFIX);
  };
  const abandon = () => {
    if (snapshot.kind !== "invitation") return;
    const prior = snapshot.view;
    stop();
    if (!scrubRestoredFragment()) { publish({ kind: "blocked" }); return; }
    publish({ kind: "invitation", view: prior.state === "redeeming" ? uncertain() :
      prior.state === "created" || prior.state === "uncertain" ? prior : unavailable });
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (changed: () => void) => {
      subscribers.add(changed);
      return () => { subscribers.delete(changed); };
    },
    preview: () => recipient?.preview() ?? Promise.resolve(false),
    redeem: (review: NonNullable<InvitationView["preview"]>, name: string, password: string) =>
      recipient?.redeem(review, name, password, "confirm-invited-account") ??
        Promise.resolve({ state: "not-started", reason: "stale" } as const),
    // Stop waiting does not cancel an account that the server may have created.
    stopWaiting: () => {
      if (snapshot.kind === "invitation" && snapshot.view.state === "redeeming") recipient?.cancel();
    },
    // A failed scrub blocks ordinary app startup. Returning to Nodarc always
    // requires an explicit action; signIn is only navigation, never login.
    continueToWorkspace: (signIn: boolean) => {
      if (snapshot.kind !== "invitation") return;
      if (snapshot.view.state === "redeeming") { recipient?.cancel(); return; }
      stop();
      publish(scrubRestoredFragment()
        ? { kind: "workspace", signIn }
        : { kind: "blocked" });
    },
    // pagehide includes bfcache; do not revive the capability on pageshow.
    abandon,
    addressChanged: () => { if (!cleanAddress()) abandon(); },
  };
}

export type InvitationEntry = ReturnType<typeof createInvitationEntry>;
