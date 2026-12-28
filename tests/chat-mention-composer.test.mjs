import { strict as assert } from "node:assert";
import test from "node:test";
import {
  mentionAt,
  mentionChoices,
  replaceMention,
} from "../src/chatMentionComposer.ts";

const member = (id, name, handle) => ({
  id,
  name,
  email: handle + "@example.invalid",
});
const me = member(1, "Reviewer", "reviewer");
const team = [
  me,
  member(2, "Sam", "sam-one"),
  member(3, "Sam", "sam-two"),
  member(4, "", "lee"),
];

test("use a unique label, never copy an email into the message", () => {
  assert.deepEqual(
    mentionChoices(team, me.email, null, "sam").map((x) => x.label),
    ["sam-one", "sam-two"],
  );
  assert.equal(mentionChoices(team, me.email, null, "lee")[0].label, "lee");
  const imported = member(5, "alias@example.invalid", "alias");
  assert.equal(
    mentionChoices([imported], me.email, null, "")[0].label,
    "alias",
  );
  assert.deepEqual(mentionChoices(team, me.email, null, "example.invalid"), []);
});

test("restrict DMs to their peer, exclude self, reserved and ambiguous handles", () => {
  assert.deepEqual(
    mentionChoices(team, me.email, 4, "").map((x) => x.id),
    [4],
  );
  assert.deepEqual(mentionChoices(team, me.email, 99, ""), []);
  assert.deepEqual(mentionChoices([me], me.email, null, ""), []);
  assert.deepEqual(
    mentionChoices([member(5, "everyone", "here")], me.email, null, ""),
    [],
  );
  assert.deepEqual(
    mentionChoices(
      [member(5, "Alex", "x"), member(6, "Alex", "x")],
      me.email,
      null,
      "",
    ),
    [],
  );
});

test("unicode query matches at caret, not inside email or a selection", () => {
  const value = "Ask @माया";
  assert.equal(mentionAt(value, value.length, value.length)?.query, "माया");
  assert.equal(mentionAt("a@b", 3, 3), null);
  assert.equal(mentionAt("@sam", 1, 3), null);
});

test("replaces exactly one token with delimiters, caret and the rest intact", () => {
  for (const [draft, pos, expected, caret] of [
    ["hi @le", 6, "hi @Lee ", 8],
    ["hi @legacy tomorrow", 6, "hi @Lee tomorrow", 8],
    ["hi @le, next", 6, "hi @Lee, next", 7],
  ]) {
    assert.deepEqual(replaceMention(draft, mentionAt(draft, pos, pos), "Lee"), {
      value: expected,
      caret,
    });
  }
});
