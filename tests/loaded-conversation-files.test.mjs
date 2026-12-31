import test from "node:test";
import assert from "node:assert/strict";
import { readLoadedChatFiles, loadedChatFileRow } from "../src/chatLoadedFileIndex.ts";

const file = (locator, kind, text, name) => ({dataset:{chatFileLocator:locator,chatFileKind:kind,chatFileName:name}, textContent:text});
const row = (message, nodes) => ({
  dataset:{chatRow:String(message)},
  querySelectorAll(selector) { assert.equal(selector,"[data-chat-file-locator]"); return nodes; }
});
const pane = rows => ({
  querySelectorAll(selector) { assert.equal(selector,"[data-chat-row]"); return rows; },
  querySelector(selector) { return rows.find(r => selector === `[data-chat-row="${r.dataset.chatRow}"]`) ?? null; }
});

test("only app-emitted, same-origin canonical attachment markers; no request or markup parsing", () => {
  const nodes = [file("/docs/guide","file","ordinary"), file("https://foreign.invalid/api/chat-image/1","image","external"),
    file("/api/chat-image/9","link","unknown kind"), file("/api/chat-image/3","file"," attachment.txt "),
    file("/api/chat-image/3","file","duplicate"), file("/api/chat-image/4?name=voice.ogg","voice","")];
  const result=readLoadedChatFiles(pane([row(4,nodes),row(8,[file("/api/chat-image/3","file","shared again"),
    file("/api/chat-image/7","image","ignored","Photo [Q2].png")]),row("bad",nodes)]));
  assert.deepEqual(result.map(f=>[f.message,f.name,f.kind]),[[8,"shared again","file"],[8,"Photo [Q2].png","image"],
    [4,"attachment.txt","file"],[4,"Voice note","voice"]]);
  assert.deepEqual(readLoadedChatFiles(null),[]);
});

test("jump rechecks origin row and locator, rejecting removed/edited or unloaded attachments", () => {
  const nodes=[file("/api/chat-image/1","file","one")], rows=[row(4,nodes)], origin=pane(rows);
  const [selected]=readLoadedChatFiles(origin);
  assert.equal(loadedChatFileRow(origin,selected),rows[0]);
  assert.equal(loadedChatFileRow(pane([row(8,nodes)]),selected),null);
  assert.equal(loadedChatFileRow(origin,{...selected,message:NaN}),null);
  nodes[0]=file("/api/chat-image/2","file","replacement");
  assert.equal(loadedChatFileRow(origin,selected),null);
  rows.length=0;
  assert.equal(loadedChatFileRow(origin,selected),null);
});
