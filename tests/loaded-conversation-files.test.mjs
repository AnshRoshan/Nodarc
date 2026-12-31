import test from "node:test";
import assert from "node:assert/strict";
import { readLoadedChatFiles, loadedChatFileRow, filterLoadedChatFiles } from "../src/chatLoadedFileIndex.ts";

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

test("category counts describe every loaded occurrence, including voice notes and duplicate references in distinct messages", () => {
  const files = readLoadedChatFiles(pane([
    row(1,[file("/api/chat-image/4","file","report")]),
    row(2,[file("/api/chat-image/9","image","photo"),file("/api/chat-image/4","file","report again")]),
    row(3,[file("/api/chat-image/8?name=note.ogg","voice","voice")])
  ]));
  const all = filterLoadedChatFiles(files,"all");
  assert.deepEqual(all.counts,{all:4,images:1,files:3});
  assert.deepEqual(all.matches.map(f=>f.message),[3,2,2,1]);
  assert.deepEqual(filterLoadedChatFiles(files,"images").matches.map(f=>f.name),["photo"]);
  assert.deepEqual(filterLoadedChatFiles(files,"files").matches.map(f=>f.name),["voice","report again","report"]);
  assert.deepEqual(filterLoadedChatFiles(files.filter(f=>f.kind!=="image"),"images"),{
    counts:{all:3,images:0,files:3},matches:[]
  });
  assert.deepEqual(filterLoadedChatFiles([],"all"),{counts:{all:0,images:0,files:0},matches:[]});
});

test("filter before pagination so older matching items are not hidden behind unrelated recent items", () => {
  const rows = [row(1,[file("/api/chat-image/41","image","old photo")])];
  for (let n=2; n<=31; n++) rows.push(row(n,[file(`/api/chat-image/${n}`,"file",`file ${n}`)]));
  const files = readLoadedChatFiles(pane(rows));
  const view = filterLoadedChatFiles(files,"images");
  assert.deepEqual(view.counts,{all:31,images:1,files:30});
  assert.deepEqual(view.matches.map(f=>f.name),["old photo"]);
  assert.equal(filterLoadedChatFiles(files,"files").matches[0].message,31);
});

test("name filter is literal, case insensitive, canonically equivalent and composes with type without changing loaded counts", () => {
  const files = readLoadedChatFiles(pane([
    row(1,[file("/api/chat-image/10","file","Résumé [Q1] (draft).txt")]),
    row(2,[file("/api/chat-image/11?name=secret-locator.txt","voice","Voice note")]),
    row(3,[file("/api/chat-image/12","image","Résumé [Q1] photo")]),
    row(4,[file("/api/chat-image/13","file","Another [Q1] report")])
  ]));
  const match = filterLoadedChatFiles(files,"all"," re\u0301sume\u0301 [q1] ");
  assert.deepEqual(match.counts,{all:4,images:1,files:3});
  assert.deepEqual(match.matches.map(f=>f.message),[3,1]);
  assert.deepEqual(filterLoadedChatFiles(files,"files","RÉSUMÉ [Q1]").matches.map(f=>f.message),[1]);
  assert.deepEqual(filterLoadedChatFiles(files,"all","[Q1]").matches.map(f=>f.message),[4,3,1]);
  assert.deepEqual(filterLoadedChatFiles(files,"all",".*").matches,[],"Punctuation never becomes a regex");
  assert.deepEqual(filterLoadedChatFiles(files,"all","secret-locator").matches,[],"Only the displayed name is searched");
  assert.deepEqual(filterLoadedChatFiles(files,"all","   ").matches,files);
  assert.deepEqual(filterLoadedChatFiles(files,"images","Another").matches,[]);
});

test("filename filtering searches the full loaded projection before pagination, leaving original names and order untouched", () => {
  const rows=[row(1,[file("/api/chat-image/200","file","older report.pdf")])];
  for(let i=2;i<=45;i++) rows.push(row(i,[file("/api/chat-image/"+i,"file","new file "+i)]));
  const files=readLoadedChatFiles(pane(rows)),before=files.map(f=>f.name);
  const result=filterLoadedChatFiles(files,"files","report");
  assert.deepEqual(result.matches.map(f=>f.message),[1]);
  assert.equal(result.counts.all,45);
  assert.deepEqual(files.map(f=>f.name),before);
});
