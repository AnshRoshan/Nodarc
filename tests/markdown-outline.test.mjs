import assert from "node:assert/strict";
import test from "node:test";
import { buildMarkdownOutline, headingFragment } from "../src/markdownOutline.ts";

test("outline aliases stay unique even when headings use duplicate suffixes", () => {
  const headings = ["Plan","Plan 2","Plan-2","Plan","Plan-3","Plan","!","?"].map((text,i) =>
    ({text,level:i%6+1,id:"unique-"+i}));
  const outline = buildMarkdownOutline(headings);
  assert.deepEqual(outline.map(item=>item.alias),["plan","plan-2","plan-2-2","plan-3","plan-3-2","plan-4","section","section-2"]);
  assert.deepEqual(outline.map(({alias,...heading})=>heading),headings);
});

test("only local heading fragments are candidates, not resource links or URLs", () => {
  for (const href of ["#plan-2","#%70lan-2"]) assert.equal(headingFragment(href),"plan-2");
  for (const href of [undefined,"#","other.md#plan","https://example.invalid/#plan","#cortex-file=abc","#invite=abc","#bad%","#x%00","#a/b"]) {
    assert.equal(headingFragment(href),null);
  }
});
