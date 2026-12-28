import test from "node:test";
import assert from "node:assert/strict";
import {
  invitationShareFragment, parseInvitationFragment, invitationRequests,
  captureInvitationRecipient, admittedInvitationName, validInvitationPassword,
} from "../src/invitationRecipient.ts";

const token = "a".repeat(64), fragment = "#invite=" + token;
const username = "fixture-user", password = "fixture-password-123", name = "Fixture Person";
const expiry = () => Math.floor(Date.now() / 1000) + 60;
const review = (extra = {}) => ({ username, org_name: "Fixture Team", expires_at: expiry(), ...extra });
const ack = { ok: true, username };
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function page(extra = {}, replace = true) {
  const location = { hash: fragment, pathname: "/", search: "", protocol: "https:", hostname: "fixture.invalid", ...extra };
  const writes = [];
  const history = { replaceState(...args) {
    writes.push(args);
    if (replace === "throw") throw new Error("history denied");
    if (replace) Object.assign(location, { hash: "", pathname: "/", search: "" });
  } };
  return { location, history, writes };
}
function scope() {
  const abort = new AbortController(); let live = true;
  return { abort, leave: () => { live = false; }, value: { signal: abort.signal, isCurrent: () => live } };
}
function fixture(t, action, pageOpts = {}, replace = true) {
  const s = scope(), p = page(pageOpts, replace), calls = [], views = [];
  const controller = captureInvitationRecipient(p, s.value, (body, signal) => {
    assert.equal(p.location.hash, "");
    assert.equal(p.location.search, "");
    assert.ok(!signal.aborted);
    calls.push({ body, signal });
    return action(body, signal);
  }, (view) => views.push(view));
  t.after(() => controller?.dispose());
  return { ...s, p, calls, views, controller };
}

test("share fragment requires explicit private intent; parser accepts only exact canonical token, never a URL", () => {
  assert.equal(invitationShareFragment(token, "share-privately"), fragment);
  assert.equal(invitationShareFragment(token, "automatic"), null);
  assert.equal(invitationShareFragment("legacy", "share-privately"), null);
  assert.equal(parseInvitationFragment(fragment), token);
  for (const bad of [token, "#invite=" + token.toUpperCase(), "#invite=" + token.slice(1), fragment + "\n",
    fragment + "&org=1", "https://foreign.invalid/" + fragment, "/" + fragment,
    "?invite=" + token, "#invite=%61" + token.slice(1), " " + fragment]) {
    assert.equal(parseInvitationFragment(bad), null);
  }
});

test("capture synchronously scrubs before any API, no request on opening; malformed, wrong path/query or insecure/scrub-failed page unavailable", async (t) => {
  const f = fixture(t, () => review());
  assert.ok(f.controller);
  assert.deepEqual(f.p.writes, [[null, "", "/"]]);
  assert.equal(f.p.location.hash, "");
  assert.equal(f.calls.length, 0);
  assert.equal(f.controller.current.state, "captured");
  assert.equal(Object.values(f.controller).includes(token), false);
  assert.doesNotMatch(JSON.stringify(f.controller.current), new RegExp(token));
  for (const [opts, replace] of [
    [{ hash: "#invite=legacy" }, true],
    [{ pathname: "/wrong" }, true],
    [{ search: "?invite=bad" }, true],
    [{ protocol: "http:", hostname: "public.invalid" }, true],
    [{}, false],
    [{}, "throw"],
  ]) {
    const invalid = fixture(t, () => { throw new Error("must never call"); }, opts, replace);
    assert.equal(invalid.controller, null);
    assert.equal(invalid.calls.length, 0);
    assert.deepEqual(invalid.p.writes, [[null, "", "/"]]);
  }
  const unrelated = fixture(t, () => { throw new Error("must never call"); }, { hash: "#other" });
  assert.equal(unrelated.controller, null);
  assert.equal(unrelated.p.writes.length, 0);
  for (const hostname of ["localhost", "127.0.0.1", "[::1]"]) {
    const local = fixture(t, () => review(), { protocol: "http:", hostname });
    assert.ok(local.controller);
    assert.equal(local.calls.length, 0);
  }
  const s = scope(), p = page();
  s.abort.abort();
  assert.equal(captureInvitationRecipient(p, s.value, () => { throw new Error("must never call"); }), null);
  assert.equal(p.location.hash, "");
});

test("same-origin capability adapter uses exact plain JSON POST, marker, no cookies/cache/referrer/redirect or raw error", async () => {
  const seen = [], signal = new AbortController().signal;
  const request = invitationRequests(async (path, opts) => {
    seen.push([path, opts]);
    return { ok: true, json: async () => ack };
  });
  await request({ action: "preview", token }, signal);
  await request({ action: "redeem", token, name, password }, signal);
  for (const [path, opts] of seen) {
    assert.equal(path, "/api/accept-invitation");
    assert.equal(opts.method, "POST");
    assert.equal(opts.mode, "same-origin");
    assert.equal(opts.credentials, "omit");
    assert.equal(opts.redirect, "error");
    assert.equal(opts.cache, "no-store");
    assert.equal(opts.referrerPolicy, "no-referrer");
    assert.deepEqual(opts.headers, { "Content-Type": "application/json", "X-Cortex-Invite-Action": "1" });
    assert.equal(opts.signal, signal);
  }
  assert.deepEqual(JSON.parse(seen[0][1].body), { action: "preview", token });
  assert.deepEqual(JSON.parse(seen[1][1].body), { action: "redeem", token, name, password });
  let parsed = false;
  const denial = invitationRequests(async () => ({ ok: false, status: 410, json: () => { parsed = true; throw new Error(password); } }));
  await assert.rejects(denial({ action: "preview", token }, signal), (e) => e.status === 410 && !e.message.includes(password));
  assert.equal(parsed, false);
  await assert.rejects(request({ action: "preview", token, extra: "not permitted" }, signal));
});

test("name and password mirror server validation, password never trimmed or altered", () => {
  assert.equal(admittedInvitationName("  Fixture Person  "), name);
  assert.equal(admittedInvitationName("😀".repeat(20)), "😀".repeat(20));
  assert.equal(admittedInvitationName("😀".repeat(21)), null);
  assert.equal(admittedInvitationName("bad\nname"), null);
  assert.equal(validInvitationPassword("😀".repeat(12)), true);
  assert.equal(validInvitationPassword("😀".repeat(19)), false);
  assert.equal(validInvitationPassword("12345678901"), false);
  assert.equal(validInvitationPassword(" ".repeat(12)), false);
  assert.equal(validInvitationPassword("123456789012\0"), false);
  assert.equal(validInvitationPassword("  123456789012  "), true);
});

test("explicit preview then exact displayed review and confirmation required; one-shot creation ACK, no username override/password/token in state or automatic login", async (t) => {
  const f = fixture(t, (body) => body.action === "preview" ? review() : ack);
  const c = f.controller;
  assert.deepEqual(await c.redeem(review(), name, password, "confirm-invited-account"), { state: "not-started", reason: "stale" });
  assert.equal(f.calls.length, 0);
  await c.preview();
  const shown = c.current.preview;
  assert.equal(shown.username, username);
  assert.equal(shown.org_name, "Fixture Team");
  assert.equal(Object.isFrozen(shown), true);
  assert.deepEqual(f.calls.map((x) => x.body), [{ action: "preview", token }]);
  assert.deepEqual(await c.redeem({ ...shown }, name, password, "confirm-invited-account"), { state: "not-started", reason: "confirmation" });
  assert.deepEqual(await c.redeem(shown, name, password, "automatic"), { state: "not-started", reason: "confirmation" });
  assert.deepEqual(await c.redeem(shown, name, "short", "confirm-invited-account"), { state: "not-started", reason: "invalid" });
  const exactPassword = "  " + password + "  ";
  const result = await c.redeem(shown, " " + name + " ", exactPassword, "confirm-invited-account");
  assert.equal(result.state, "created");
  assert.equal(result.username, username);
  assert.equal(result.isCurrent(), true);
  assert.match(c.current.message, /Sign in normally/);
  assert.deepEqual(f.calls.map(({ body }) => body), [
    { action: "preview", token },
    { action: "redeem", token, name, password: exactPassword },
  ]);
  assert.equal(await c.preview(), false);
  assert.deepEqual(await c.redeem(shown, name, password, "confirm-invited-account"), { state: "not-started", reason: "stale" });
  assert.equal(f.calls.length, 2);
  for (const value of [JSON.stringify(c), JSON.stringify(c.current), JSON.stringify(f.views)]) {
    assert.doesNotMatch(value, new RegExp(token));
    assert.doesNotMatch(value, new RegExp(password));
    assert.doesNotMatch(value, /Fixture Person/);
  }
  f.abort.abort();
  assert.equal(result.isCurrent(), false);
  assert.equal(c.current.state, "closed");
});

test("preview transient retry is explicit; expired/malformed/revoked target is unavailable and discarded", async (t) => {
  let n = 0;
  const f = fixture(t, () => {
    if (++n === 1) throw Object.assign(new Error(token), { status: 503 });
    return review();
  });
  assert.equal(await f.controller.preview(), false);
  assert.equal(f.controller.current.state, "error");
  assert.doesNotMatch(f.controller.current.message, new RegExp(token));
  assert.equal(f.calls.length, 1);
  await f.controller.preview();
  assert.equal(f.controller.current.state, "previewed");
  assert.equal(f.calls.length, 2);
  for (const value of [review({ expires_at: 1 }), review({ token }), review({ username: "bad user" }),
    review({ org_name: "" }), review({ expires_at: "123" }), null]) {
    const bad = fixture(t, () => value);
    assert.equal(await bad.controller.preview(), false);
    assert.equal(bad.controller.current.state, "unavailable");
    assert.equal(await bad.controller.preview(), false);
    assert.equal(bad.calls.length, 1);
  }
  const revoked = fixture(t, () => { throw Object.assign(new Error(token), { status: 410 }); });
  assert.equal(await revoked.controller.preview(), false);
  assert.equal(revoked.controller.current.state, "unavailable");
  assert.equal(await revoked.controller.preview(), false);
});

test("expired reviewed capability cannot redeem; no account request after local expiry timer", { timeout: 5000 }, async (t) => {
  const f = fixture(t, () => review({ expires_at: Math.floor(Date.now() / 1000) + 2 }));
  await f.controller.preview();
  const shown = f.controller.current.preview;
  await new Promise((resolve) => setTimeout(resolve, 2100));
  assert.equal(f.controller.current.state, "unavailable");
  assert.deepEqual(await f.controller.redeem(shown, name, password, "confirm-invited-account"), { state: "not-started", reason: "stale" });
  assert.equal(f.calls.length, 1);
});

test("malformed success/lost acknowledgement is uncertain, no session or retry, definitive rejection also consumes local capability", async (t) => {
  for (const response of [null, { ok: true, username: "wrong" }, { ok: true, username, session: "unexpected" }, undefined]) {
    const f = fixture(t, (body) => {
      if (body.action === "preview") return review();
      if (response === undefined) throw Object.assign(new Error(password), { status: 503 });
      return response;
    });
    await f.controller.preview();
    const shown = f.controller.current.preview;
    const result = await f.controller.redeem(shown, name, password, "confirm-invited-account");
    assert.equal(result.state, "uncertain");
    assert.match(result.message, /signing in normally/);
    assert.doesNotMatch(result.message, new RegExp(password));
    assert.equal(await f.controller.preview(), false);
    assert.equal((await f.controller.redeem(shown, name, password, "confirm-invited-account")).state, "not-started");
    assert.equal(f.calls.length, 2);
  }
  for (const status of [400, 403, 410, 429]) {
    const f = fixture(t, (body) => {
      if (body.action === "preview") return review();
      throw Object.assign(new Error(token), { status });
    });
    await f.controller.preview();
    const result = await f.controller.redeem(f.controller.current.preview, name, password, "confirm-invited-account");
    assert.equal(result.state, "rejected");
    assert.equal(await f.controller.preview(), false);
    assert.equal(f.calls.length, 2);
  }
});

test("scope disposal/cancel fences late preview and post-dispatch redeem, duplicate click cannot create parallel attempt", async (t) => {
  const slow = deferred(), old = fixture(t, () => slow.promise);
  const waiting = old.controller.preview();
  old.abort.abort();
  slow.resolve(review());
  assert.equal(await waiting, false);
  assert.equal(old.calls[0].signal.aborted, true);
  assert.equal(old.controller.current.state, "closed");
  const other = fixture(t, () => review({ username: "new-visit" }));
  await other.controller.preview();
  assert.equal(other.controller.current.preview.username, "new-visit");

  const pending = deferred();
  const f = fixture(t, (body) => body.action === "preview" ? review() : pending.promise);
  const c = f.controller;
  await c.preview();
  const shown = c.current.preview;
  const work = c.redeem(shown, name, password, "confirm-invited-account");
  assert.deepEqual(await c.redeem(shown, name, password, "confirm-invited-account"), { state: "not-started", reason: "busy" });
  c.cancel();
  assert.equal((await work).state, "uncertain");
  assert.equal(c.current.state, "uncertain");
  assert.equal(f.calls[1].signal.aborted, true);
  pending.resolve(ack);
  assert.equal(await c.preview(), false);
  assert.equal(f.calls.length, 2);
});
