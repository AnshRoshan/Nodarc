import assert from "node:assert/strict";
import test from "node:test";
import { insertComposerEmoji } from "../src/chatComposerEmoji.ts";

test("insert at a middle caret and preserve both surrounding substrings", () => {
  assert.deepEqual(insertComposerEmoji("left right", 5, 5, "😀"), {value:"left 😀right",caret:7});
  assert.deepEqual(insertComposerEmoji("", 0, 0, "❤️"), {value:"❤️",caret:2});
  assert.deepEqual(insertComposerEmoji("abc", 0, 0, "✨"), {value:"✨abc",caret:1});
});

test("replace an ordinary or full astral selection and use UTF-16 caret offsets", () => {
  assert.deepEqual(insertComposerEmoji("a🧪b",1,3,"❤️"),{value:"a❤️b",caret:3});
  assert.deepEqual(insertComposerEmoji("a🧪b",3,3,"👍"),{value:"a🧪👍b",caret:5});
  assert.deepEqual(insertComposerEmoji("abc def",0,3,"😂"),{value:"😂 def",caret:2});
  assert.deepEqual(insertComposerEmoji("a😂b",1,3,"😂"),{value:"a😂b",caret:3});
});

test("invalid or surrogate-splitting offsets do not mutate the draft", () => {
  for (const [start,end] of [[2,2],[0,2],[2,3],[-1,2],[3,1],[0,5],[1.5,2],[NaN,2]]) {
    assert.equal(insertComposerEmoji("a🧪b",start,end,"🔥"),null);
  }
});
