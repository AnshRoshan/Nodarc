import assert from "node:assert/strict";
import test from "node:test";
import { inlineCssText, localStylesheetHref, requestedStylesheets, MAX_PREVIEW_STYLESHEETS } from "../src/htmlPreviewAssets.ts";

test("classify local stylesheet links without changing nonlocal URL behavior", () => {
  for (const href of ["https://example.invalid/style.css","//example.invalid/a.css","data:text/css,","javascript:x",null]) {
    assert.equal(localStylesheetHref(href),null);
  }
  for (const href of ["#fragment","?query",""]) assert.equal(localStylesheetHref(href),href);
  assert.equal(localStylesheetHref(" ./theme.css?version=1 "),"./theme.css?version=1");
  assert.equal(localStylesheetHref("/theme.CSS"),"/theme.CSS");
});

test("only bounded CSS references are requested; duplicates and text/JS do not consume work", () => {
  const links=["#fragment","?query","","secrets.md","app.js","style.css","style.css","theme.CSS?x=1","bad%xx.css","x%2ecss",...Array.from({length:20},(_,i)=>`style-${i}.css`)];
  const result=requestedStylesheets(links);
  assert.equal(result.length,MAX_PREVIEW_STYLESHEETS);
  assert.ok(result.includes("style.css") && result.includes("x%2ecss"));
  assert.ok(!result.includes("secrets.md") && !result.includes("app.js") && !result.includes("bad%xx.css"));
  assert.deepEqual(requestedStylesheets(["b.css","a.css","a.css"]),requestedStylesheets(["a.css","b.css"]));
});

test("inlined CSS cannot terminate the HTML style element", () => {
  const css='p::before{content:"</STYLE><img src=x>"}';
  const safe=inlineCssText(css);
  assert.ok(!/<\/style/i.test(safe));
  assert.equal(safe,'p::before{content:"\\3c /STYLE><img src=x>"}');
});
