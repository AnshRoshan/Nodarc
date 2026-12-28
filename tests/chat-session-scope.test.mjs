import assert from "node:assert/strict";
import test from "node:test";
import {
  chatAccessLost,
  resolvedChatTarget,
  advanceVisibleRead,
  chatSessionKey,
  createChatReadFence,
} from "../src/chatSessionScope.ts";

test("session keys separate orgs, viewers and group/DM targets but ignore the selected group in DMs", () => {
  const group = { kind: "group" };
  const dm = { kind: "dm", userId: 8 };
  const source = chatSessionKey("viewer", 1, 8, group);
  assert.equal(source, chatSessionKey("viewer", 1, 8, { ...group }));
  assert.notEqual(source, chatSessionKey("viewer", 1, 7, group));
  assert.notEqual(source, chatSessionKey("viewer", 2, 8, group));
  assert.notEqual(source, chatSessionKey("other", 1, 8, group));
  assert.notEqual(source, chatSessionKey("viewer", 1, 8, dm));
  assert.equal(
    chatSessionKey("viewer", 1, 8, dm),
    chatSessionKey("viewer", 1, 99, { ...dm }),
  );
});

test("slow reads can render before a newer read finishes; late old results cannot overwrite newer ones", () => {
  const fence = createChatReadFence();
  const slow = fence.begin();
  const newer = fence.begin();
  assert.equal(fence.accept(slow), true);
  assert.equal(fence.accept(newer), true);
  const old = fence.begin();
  const newest = fence.begin();
  assert.equal(fence.accept(newest), true);
  assert.equal(fence.accept(old), false);
});

test("invalidation rejects every outstanding read without locking out future reads", () => {
  const fence = createChatReadFence();
  const before = fence.begin();
  const alsoBefore = fence.begin();
  fence.invalidate();
  assert.equal(fence.accept(before), false);
  assert.equal(fence.accept(alsoBefore), false);
  assert.equal(fence.accept(fence.begin()), true);
});

test("only a selected current group or roster peer can open a conversation", () => {
  const groups = [{ id: 7, org_id: 5 }, { id: 8, org_id: 6 }];
  const members = [{ id: 9 }];
  const resolve = (org, group, target) => resolvedChatTarget(org, groups, members, group, target);
  assert.equal(resolve(null, 7, { kind: "group" }), null);
  assert.equal(resolve(5, 7, { kind: "group" }), "g:7");
  assert.equal(resolve(5, 8, { kind: "group" }), null);
  assert.equal(resolve(5, 123, { kind: "group" }), null);
  assert.equal(resolve(5, null, { kind: "group" }), null);
  assert.equal(resolve(5, null, { kind: "dm", userId: 9 }), "dm:9");
  assert.equal(resolve(5, 7, { kind: "dm", userId: 10 }), null);
  assert.equal(resolve(null, 7, { kind: "dm", userId: 9 }), null);
});

test("authorization failures are distinct from transient transport failures", () => {
  for (const status of [401, 403, 404]) assert.equal(chatAccessLost({status}), true);
  for (const error of [null, undefined, {status: 429}, {status: 503}, new Error("403")])
    assert.equal(chatAccessLost(error), false);
});

test("only newer real message ids advance the selected thread watermark", () => {
  const markers = { "g:5": 20, "dm:9": 2 };
  for (const id of [NaN, Infinity, -1, 0, 1.1, 19, 20])
    assert.equal(advanceVisibleRead(markers, "g:5", id), markers);
  const next = advanceVisibleRead(markers, "dm:9", 21);
  assert.deepEqual(next, { "g:5": 20, "dm:9": 21 });
  assert.equal(markers["dm:9"], 2);
});
