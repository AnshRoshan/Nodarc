import assert from "node:assert/strict";
import test from "node:test";
import {
  conversationMatchesFilter,
  emptyConversationLabel,
} from "../src/chatConversationFilter.ts";

test("unread filter accepts both kinds only with a positive projected count", () => {
  for (const kind of ["group", "dm"]) {
    for (const unread of [undefined, 0, -1, NaN])
      assert.equal(conversationMatchesFilter("unread", kind, unread), false);
    for (const unread of [1, 8, 100])
      assert.equal(conversationMatchesFilter("unread", kind, unread), true);
  }
});

test("all existing filters retain their behavior for read and unread rows", () => {
  for (const count of [undefined, 0, 1, 100]) {
    assert.equal(conversationMatchesFilter("people", "dm", count), true);
    assert.equal(conversationMatchesFilter("people", "group", count), false);
    assert.equal(conversationMatchesFilter("groups", "group", count), true);
    assert.equal(conversationMatchesFilter("groups", "dm", count), false);
    assert.equal(conversationMatchesFilter("all", "group", count), true);
    assert.equal(conversationMatchesFilter("all", "dm", count), true);
  }
});

test("empty filter and search labels distinguish caught-up from no matches", () => {
  assert.equal(emptyConversationLabel("unread", false), "No unread chats.");
  assert.equal(emptyConversationLabel("unread", true), "No unread chats match your search.");
  assert.equal(emptyConversationLabel("people", false), "No one else in your org yet.");
  assert.equal(emptyConversationLabel("groups", false), "No groups yet — create one to start chatting.");
  assert.equal(emptyConversationLabel("all", false), "No chats yet.");
  for (const filter of ["all", "groups", "people"])
    assert.equal(emptyConversationLabel(filter, true), "No chats match your search.");
});
