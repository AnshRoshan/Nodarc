import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { makeChatMentionPlugin } from "../src/chatMentionRender.ts";

const me = { name: "माया", email: "sam@example.invalid" };
const roster = [me, { name: "Sam Lee", email: "lee@example.invalid" },
  { name: "A+B", email: "a.b@example.invalid" }];
function render(body, members = roster) {
  return renderToStaticMarkup(createElement(Markdown, {
    remarkPlugins: [remarkGfm],
    rehypePlugins: [makeChatMentionPlugin(members, me.email, me.name)],
  }, body));
}

test("shows Unicode and mixed-case personal mentions exactly as typed", () => {
  const html = render("Hi (@माया), @SAM. Also @Sam Lee, @A+B and @a.b.");
  assert.match(html, /\(<span class="mention mention-me">@माया<\/span>\),/);
  assert.match(html, /<span class="mention mention-me">@SAM<\/span>\./);
  for (const alias of ["@Sam Lee", "@A+B", "@a.b"])
    assert.ok(html.includes('<span class="mention">' + alias + '</span>'));
});

test("common prefixes, addresses, handles and combining marks are not mentions", () => {
  const html = render("Look at other@sam.example, @SAMUEL, @sam.dev, @sam-1, @sam_1, @मायावी or @@sam.");
  assert.doesNotMatch(html, /class="mention/);
});

test("code, links, image descriptions and fenced content stay inert", () => {
  const html = render("Mention `@sam` or [@sam](https://example.invalid/sam)\n\n![photo @sam](/photo.png)\n\n```\n@sam\n```");
  assert.doesNotMatch(html, /class="mention/);
  assert.match(html, /<code>@sam<\/code>/);
  assert.match(html, /alt="photo @sam"/);
});

test("an ambiguous display alias is not a personal callout", () => {
  const html = render("Hi @माया. @SAM?", [...roster, { name: "माया", email: "other@example.invalid" }]);
  assert.ok(html.includes('<span class="mention">@माया</span>'));
  assert.ok(html.includes('<span class="mention mention-me">@SAM</span>'));
});

test("reserved broadcast labels and imported email display names stay literal", () => {
  const html = render("@everyone @here @person@example.invalid", [
    { name: "everyone", email: "here@example.invalid" },
    { name: "person@example.invalid", email: "other@example.invalid" },
  ]);
  assert.doesNotMatch(html, /class="mention/);
});
