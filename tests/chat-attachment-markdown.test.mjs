import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { formatChatAttachment, isChatAttachmentLocator, singleChatAttachment } from "../src/chatAttachmentMarkdown.ts";

test("ordinary standalone links are not converted to attachment cards", () => {
  for (const url of ["https://example.invalid/guide","/docs/guide","/api/chat-image-invalid",
    "/api/chat-image/4/extra","/api/chat-image/4?other=x","/api/chat-image/4#fragment",
    "https://example.invalid/api/chat-image/4","//example.invalid/api/chat-image/4"]) {
    assert.equal(singleChatAttachment(`[Open guide](${url})`),null);
    assert.equal(isChatAttachmentLocator(url),false);
  }
});

test("existing exact group/DM upload references preserve file, image and voice cards", () => {
  assert.deepEqual(singleChatAttachment("[résumé.txt](/api/chat-image/42)"),
    {kind:"file",url:"/api/chat-image/42",name:"résumé.txt"});
  assert.deepEqual(singleChatAttachment("![Image](/api/chat-image/42)"),
    {kind:"image",url:"/api/chat-image/42",name:"Image"});
  assert.deepEqual(singleChatAttachment("[Voice note](/api/chat-image/42?name=voice-123.webm)"),
    {kind:"voice",url:"/api/chat-image/42?name=voice-123.webm",name:"Voice note"});
  assert.equal(singleChatAttachment("Read this: [file](/api/chat-image/42)"),null);
  for (const invalid of ["/api/chat-image/42\n"," /api/chat-image/42","/api/chat-image/0",
    "/api/chat-image/01","/api/chat-image/42?name=x.webm&extra=x","/api/chat-image/42?name="]) {
    assert.equal(isChatAttachmentLocator(invalid),false);
    assert.throws(()=>formatChatAttachment("file",invalid));
  }
});

test("generated labels preserve Unicode and punctuation in both card and actual Markdown renderer", () => {
  const label="résumé [Q1] (final) *note* _team_ `code` &copy; <draft> ~old~ ! | \\ archive.txt";
  const url="/api/chat-image/11";
  const markdown=formatChatAttachment(label,url);
  assert.deepEqual(singleChatAttachment(markdown),{kind:"file",url,name:label});
  assert.equal(singleChatAttachment("Message "+markdown),null);
  const html=renderToStaticMarkup(createElement(Markdown,{remarkPlugins:[remarkGfm]},"Message "+markdown));
  const expected=renderToStaticMarkup(createElement("a",{href:url},label));
  assert.ok(html.includes(expected),html);
  const image=formatChatAttachment(label,url,true);
  assert.deepEqual(singleChatAttachment(image),{kind:"image",url,name:label});
  const imageHtml=renderToStaticMarkup(createElement(Markdown,{remarkPlugins:[remarkGfm]},"Photo "+image));
  const imageExpected=renderToStaticMarkup(createElement("img",{src:url,alt:label}));
  assert.ok(imageHtml.includes(imageExpected),imageHtml);
});

test("generated filename cannot add a second Markdown target or line structure", () => {
  const filename="draft](https://example.invalid/other)\n[second].txt";
  const escaped=formatChatAttachment(filename,"/api/chat-image/13");
  const single=singleChatAttachment(escaped);
  assert.equal(single.name,filename.replace("\n"," "));
  assert.equal(single.url,"/api/chat-image/13");
  const html=renderToStaticMarkup(createElement(Markdown,{remarkPlugins:[remarkGfm]},"Shared "+escaped));
  assert.equal((html.match(/href=/g)||[]).length,1);
  assert.ok(html.includes('href="/api/chat-image/13"'));
  assert.doesNotMatch(html,/href="https:\/\/example.invalid/);
});
