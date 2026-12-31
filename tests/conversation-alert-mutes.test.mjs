import assert from "node:assert/strict";
import test from "node:test";
import {
  ConversationAlertModes,
  conversationAlertModeTightened,
  effectiveConversationAlertMode,
} from "../src/conversationAlertMutes.ts";
import { advanceNotificationWatermark } from "../src/desktopNotifications.ts";

test("group and DM IDs are independent; one exact visit admits current conversations only", () => {
  const modes = new ConversationAlertModes(), visit = {}, allowed = new Set(["g:10", "dm:10", "g:20"]);
  modes.reconcile(visit, allowed);
  assert.equal(modes.setMode(visit, "g:10", "muted"), true);
  assert.equal(modes.mode(visit, "g:10"), "muted");
  assert.equal(modes.mode(visit, "dm:10"), "default");
  assert.equal(modes.setMode(visit, "dm:10", "mentions"), true);
  assert.equal(modes.setMode(visit, "g:10", "default"), true);
  assert.equal(modes.mode(visit, "g:10"), "default");
  assert.equal(modes.mode(visit, "dm:10"), "mentions");
  assert.equal(modes.setMode(visit, "dm:10", "mentions"), false);
  assert.equal(modes.setMode(visit, "g:999", "mentions"), null);
  assert.equal(modes.setMode({}, "g:20", "muted"), null);
  assert.equal(modes.setMode(visit, "g:20", "invalid"), null);
});

test("admitted roster removal clears only the removed choice and re-admission does not restore it", () => {
  const modes = new ConversationAlertModes(), visit = {}, allowed = new Set(["g:10", "dm:20"]);
  modes.reconcile(visit, allowed);
  modes.setMode(visit, "g:10","mentions"); modes.setMode(visit, "dm:20","muted");
  assert.equal(modes.reconcile(visit, new Set(["dm:20"])), true);
  assert.equal(modes.mode(visit, "g:10"), "default");
  assert.equal(modes.mode(visit, "dm:20"), "muted");
  assert.equal(modes.setMode(visit, "g:10","muted"), null);
  modes.reconcile(visit, allowed);
  assert.equal(modes.mode(visit, "g:10"), "default");
});

test("new opaque visit, loss of accepted scope and explicit logout never revive either restrictive choice", () => {
  const modes = new ConversationAlertModes(), a = {}, b = {}, aAgain = {}, allowed = new Set(["g:10"]);
  modes.reconcile(a, allowed); modes.setMode(a, "g:10","muted");
  assert.equal(modes.reconcile(b, allowed), true);
  assert.equal(modes.mode(b, "g:10"), "default");
  assert.equal(modes.setMode(a, "g:10","mentions"), null);
  modes.setMode(b, "g:10","mentions"); modes.reconcile(aAgain, allowed);
  assert.equal(modes.mode(aAgain, "g:10"), "default");
  modes.setMode(aAgain, "g:10","mentions"); modes.reconcile(null, allowed);
  assert.equal(modes.setMode(aAgain, "g:10","muted"), null);
  modes.reconcile(aAgain, allowed);
  assert.equal(modes.mode(aAgain, "g:10"), "default");
  modes.setMode(aAgain, "g:10","muted"); modes.clearChoices();
  assert.equal(modes.mode(aAgain, "g:10"), "default");
});

test("the per-conversation mode cannot widen any general setting", () => {
  const choices = ["default", "mentions", "muted"];
  for (const [global, expected] of [
    ["all", ["all", "mentions", "silent"]],
    ["mentions", ["mentions", "mentions", "silent"]],
    ["silent", ["silent", "silent", "silent"]],
  ]) {
    assert.deepEqual(choices.map(mode => effectiveConversationAlertMode(global,mode)), expected);
  }
});

test("only a stricter local choice closes that thread's transient alerts", () => {
  const choices = ["default", "mentions", "muted"];
  for (const [i,before] of choices.entries())
    for (const [j,after] of choices.entries())
      assert.equal(conversationAlertModeTightened(before,after),j>i);
});

test("watermark advances even when muted or when mentions-only suppresses a message, so no replay on relaxing", () => {
  const modes = new ConversationAlertModes(), visit = {}, seen = {};
  modes.reconcile(visit, new Set(["g:10", "dm:20"]));
  function alert(key,id,mention=false) {
    if (!advanceNotificationWatermark(seen,key,id)) return false;
    const mode=effectiveConversationAlertMode("all",modes.mode(visit,key));
    return mode==="all" || (mode==="mentions" && mention);
  }
  assert.equal(alert("g:10",100),false); assert.equal(alert("dm:20",200),false);
  modes.setMode(visit,"g:10","muted");
  assert.equal(alert("g:10",101,true),false);
  assert.equal(alert("dm:20",201),true);
  modes.setMode(visit,"g:10","mentions");
  assert.equal(alert("g:10",101,true),false);
  assert.equal(alert("g:10",102),false);
  assert.equal(alert("g:10",103,true),true);
  assert.equal(alert("g:10",104),false);
  modes.setMode(visit,"g:10","default");
  assert.equal(alert("g:10",104),false);
  assert.equal(alert("g:10",105),true);
});
