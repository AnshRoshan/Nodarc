import assert from "node:assert/strict";
import test from "node:test";
import { ConversationAlertMutes } from "../src/conversationAlertMutes.ts";
import { advanceNotificationWatermark } from "../src/desktopNotifications.ts";

test("group and DM IDs are independent; one exact visit admits only current conversations", () => {
  const mute = new ConversationAlertMutes(), visit = {}, allowed = new Set(["g:10", "dm:10", "g:20"]);
  mute.reconcile(visit, allowed);
  assert.equal(mute.toggle(visit, "g:10"), true);
  assert.equal(mute.isMuted(visit, "g:10"), true);
  assert.equal(mute.isMuted(visit, "dm:10"), false);
  assert.equal(mute.toggle(visit, "dm:10"), true);
  assert.equal(mute.toggle(visit, "g:10"), false);
  assert.equal(mute.isMuted(visit, "g:10"), false);
  assert.equal(mute.isMuted(visit, "dm:10"), true);
  assert.equal(mute.toggle(visit, "g:999"), null);
  assert.equal(mute.toggle({}, "g:20"), null);
});

test("admitted roster removal clears only the removed choice and re-admission does not restore it", () => {
  const mute = new ConversationAlertMutes(), visit = {}, allowed = new Set(["g:10", "dm:20"]);
  mute.reconcile(visit, allowed);
  mute.toggle(visit, "g:10"); mute.toggle(visit, "dm:20");
  assert.equal(mute.reconcile(visit, new Set(["dm:20"])), true);
  assert.equal(mute.isMuted(visit, "g:10"), false);
  assert.equal(mute.isMuted(visit, "dm:20"), true);
  assert.equal(mute.toggle(visit, "g:10"), null);
  mute.reconcile(visit, allowed);
  assert.equal(mute.isMuted(visit, "g:10"), false);
});

test("new opaque visit, loss of accepted scope and explicit logout never revive old choices", () => {
  const mute = new ConversationAlertMutes(), a = {}, b = {}, aAgain = {}, allowed = new Set(["g:10"]);
  mute.reconcile(a, allowed); mute.toggle(a, "g:10");
  assert.equal(mute.reconcile(b, allowed), true);
  assert.equal(mute.isMuted(b, "g:10"), false);
  assert.equal(mute.toggle(a, "g:10"), null);
  mute.toggle(b, "g:10");
  mute.reconcile(aAgain, allowed);
  assert.equal(mute.isMuted(aAgain, "g:10"), false);
  mute.toggle(aAgain, "g:10"); mute.reconcile(null, allowed);
  assert.equal(mute.toggle(aAgain, "g:10"), null);
  mute.reconcile(aAgain, allowed);
  assert.equal(mute.isMuted(aAgain, "g:10"), false);
  mute.toggle(aAgain, "g:10"); mute.clearChoices();
  assert.equal(mute.isMuted(aAgain, "g:10"), false);
});

test("the existing watermark still advances while a thread is muted, so unmute cannot replay", () => {
  const mute = new ConversationAlertMutes(), visit = {}, seen = {};
  mute.reconcile(visit, new Set(["g:10", "dm:20"]));
  const alert = (key,id) => advanceNotificationWatermark(seen,key,id) && !mute.isMuted(visit,key);
  assert.equal(alert("g:10", 100), false); assert.equal(alert("dm:20", 200), false);
  mute.toggle(visit,"g:10");
  assert.equal(alert("g:10",101),false);
  assert.equal(alert("dm:20",201),true);
  mute.toggle(visit,"g:10");
  assert.equal(alert("g:10",101),false);
  assert.equal(alert("g:10",102),true);
});
