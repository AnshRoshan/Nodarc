import assert from "node:assert/strict";
import test from "node:test";
import { assessChatBody, composeChatBody, MAX_CHAT_MESSAGE_BYTES } from "../src/chatMessageBudget.ts";
import { admittedReplyText, replyBodyFitsWire } from "../src/chatReplySender.ts";

test("message budget measures UTF-8 at the exact backend boundary", () => {
  const ascii = "a".repeat(MAX_CHAT_MESSAGE_BYTES);
  const emoji = "🧪".repeat(2000);
  const combining = "e\u0301".repeat(2666) + "é";
  for (const body of [ascii, emoji, combining]) {
    const budget = assessChatBody(body);
    assert.deepEqual(budget, {status:"ready", bytes:8000, text:body});
    const over = assessChatBody(body + "🧪");
    assert.deepEqual(over, {status:"too-large", bytes:8004, text:body+"🧪"});
  }
});

test("Rust Unicode whitespace semantics, not JavaScript trim, drive the actual submitted body", () => {
  const whitespace = "\u0085\u00a0\u2003\u000d\u3000";
  assert.deepEqual(composeChatBody(whitespace, []), {status:"empty",bytes:0,text:""});
  assert.deepEqual(assessChatBody(whitespace + "🧪" + whitespace), {status:"ready",bytes:4,text:"🧪"});
  assert.deepEqual(assessChatBody("\ufeff"), {status:"ready",bytes:3,text:"\ufeff"});
  const multiline = "first\n\u0085second";
  assert.equal(assessChatBody(multiline).text,multiline);
});

test("attachment Markdown bytes and joining newline count; attachments alone are valid", () => {
  const first="[résumé.txt](/api/chat-image/4)";
  const second="![image](/api/chat-image/5)";
  const encoder = new TextEncoder();
  const refs = [first,second].join("\n");
  const refBytes = encoder.encode(refs).length;
  assert.deepEqual(composeChatBody(" \n", [first,second]), {status:"ready",bytes:refBytes,text:refs});
  const text = "a".repeat(8000-refBytes-1);
  assert.deepEqual(composeChatBody(text,[first,second]), {status:"ready",bytes:8000,text:text+"\n"+refs});
  assert.deepEqual(composeChatBody(text+"x",[first,second]), {status:"too-large",bytes:8001,text:text+"x\n"+refs});
  assert.equal(composeChatBody(text,[]).text,text);
});

test("unpaired surrogates are not silently replaced or counted as valid UTF-8", () => {
  for (const invalid of ["\ud800", "x\udfff", "\ud800\ud800", "🧪\udfff"]) {
    assert.deepEqual(assessChatBody(invalid),{status:"invalid",text:invalid,bytes:null});
    assert.equal(admittedReplyText(invalid),null);
  }
  assert.deepEqual(assessChatBody("\ud83e\uddea"),{status:"ready",bytes:4,text:"🧪"});
});

test("reply budget preserves the stricter encrypted request limit as well as text limit", () => {
  for (const kind of ["group","dm"]) {
    const normal="a".repeat(8000), escaped="\u0001".repeat(8000);
    assert.equal(admittedReplyText(normal),normal);
    assert.equal(admittedReplyText(escaped),escaped);
    assert.equal(replyBodyFitsWire(kind,5,7,normal),true);
    assert.equal(replyBodyFitsWire(kind,5,7,escaped),false);
    assert.equal(replyBodyFitsWire(kind,5,7,normal+"x"),false);
  }
});
