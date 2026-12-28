// Manual mounted MarkdownPreview/actual Mermaid regression under the same CSP
// as the production server, using an intercepted fictional origin only.
// Requires npm ci plus an isolated esbuild and Playwright toolchain:
// NODE_PATH=<toolchain/node_modules> NODARC_TEST_CHROMIUM=<chromium> node scripts/markdown-mermaid-browser.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { build } = require("esbuild"), { chromium } = require("playwright");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const examples = [
  'flowchart TD\n A["<b>Nodarc</b> &amp; team <span onmouseover=\'return false\'>Ready</span>"] --> B["Review"]',
  'sequenceDiagram\n participant Alice\n participant Bob\n Alice->>Bob: Review together',
  'block-beta\n columns 2\n a["Alpha"] b["Beta"]',
  'flowchart TD\n A[unterminated',
];
const markdowns = examples.map(code => "\x60\x60\x60mermaid\n" + code + "\n\x60\x60\x60");
const bundled = await build({
  absWorkingDir: root, bundle: true, write: false, minify: true,
  platform: "browser", format: "esm", target: "es2022", jsx: "automatic",
  outdir: "out", metafile: true,
  loader: { ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "dataurl", ".svg": "dataurl", ".png": "dataurl" },
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false", "import.meta.env.PROD": "true" },
  stdin: { resolveDir: root, sourcefile: "mermaid-fixture.jsx", loader: "jsx", contents: `
    import React from "react"; import {createRoot} from "react-dom/client";
    import {ChakraProvider} from "@chakra-ui/react";
    import MarkdownPreview from "./src/MarkdownPreview";
    import theme from "./src/theme";
    const samples = ${JSON.stringify(markdowns)};
    const i = Number(location.search.slice(1));
    createRoot(document.querySelector("main")).render(
      <ChakraProvider theme={theme}><MarkdownPreview text={samples[i]}
        workspaceFiles={[]} onOpenFile={()=>{throw Error("Unexpected file navigation")}} /></ChakraProvider>);
  ` },
});
assert.ok(Object.keys(bundled.metafile.inputs).some(p => p.includes("node_modules/mermaid/dist/mermaid.core.mjs")));
assert.ok(Object.keys(bundled.metafile.inputs).some(p => p.includes("node_modules/dompurify/dist/")));
assert.ok(Object.keys(bundled.metafile.inputs).some(p => p.includes("node_modules/es-toolkit/")));
const js = bundled.outputFiles.find(f => f.path.endsWith(".js")).text;
const css = bundled.outputFiles.find(f => f.path.endsWith(".css"))?.text ?? "";
const policy = readFileSync(resolve(root, "rustpad-server/src/lib.rs"), "utf8").match(/const CSP: &str = "([\s\S]*?)";/);
assert.ok(policy, "production CSP constant must be present");
const csp = policy[1].replace(/\\\n\s*/g, "");
assert.ok(csp.includes("script-src 'self' 'wasm-unsafe-eval'"));
const browser = await chromium.launch({
  headless: true,
  ...(process.env.NODARC_TEST_CHROMIUM ? { executablePath: process.env.NODARC_TEST_CHROMIUM } : {}),
});
try {
  const origin = "https://markdown.example.invalid";
  for (let i = 0; i < examples.length; i++) {
    const page = await browser.newPage({viewport: {width: 950, height: 700}, serviceWorkers: "block"});
    const errors = [], unexpected = [], violations = [];
    page.on("pageerror", e => errors.push(e.message));
    page.on("console", m => {
      if (m.type() === "error" && /content security policy|violates the following.*directive/i.test(m.text())) violations.push(m.text());
    });
    page.setDefaultTimeout(45000);
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin === origin && url.pathname === "/") return route.fulfill({
        contentType: "text/html",
        headers: {"content-security-policy": csp},
        body: '<!doctype html><html><head><link rel="stylesheet" href="/app.css"></head><body><main></main><script type="module" src="/app.js"></script></body></html>',
      });
      if (url.origin === origin && url.pathname === "/app.js") return route.fulfill({contentType: "application/javascript", body: js});
      if (url.origin === origin && url.pathname === "/app.css") return route.fulfill({contentType: "text/css", body: css});
      unexpected.push(url.origin + url.pathname);
      await route.abort();
    });
    await page.routeWebSocket("**/*", ws => ws.close());
    await page.goto(origin + "/?" + i, {waitUntil: "domcontentloaded", timeout: 60000});
    if (i < 3) {
      const figure = page.getByRole("figure", {name: "Mermaid diagram"});
      await figure.locator("svg").waitFor();
      const content = await figure.innerText();
      for (const needle of i === 0 ? ["Nodarc", "Ready", "Review"] : i === 1 ? ["Alice", "Bob", "Review together"] : ["Alpha", "Beta"]) {
        assert.ok(content.includes(needle), content);
      }
      const unsafe = await figure.evaluate(el => [...el.querySelectorAll("*")].flatMap(node =>
        [...node.attributes].filter(a => /^on/i.test(a.name)).map(a => a.name)));
      assert.deepEqual(unsafe, [], "diagram should not retain inline event attributes");
      assert.equal(await figure.locator("script").count(), 0);
      assert.equal(await page.getByRole("alert").count(), 0);
    } else {
      await page.getByRole("alert").filter({hasText: "Mermaid diagram:"}).waitFor();
      assert.equal(await page.getByRole("figure", {name: "Mermaid diagram"}).count(), 0);
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(violations, []);
    assert.deepEqual(unexpected, []);
    console.log("PASS fixture", i);
    await page.close();
  }
  console.log("PASS mounted MarkdownPreview with real Mermaid/DOMPurify/es-toolkit: flowchart, sequence, block, invalid diagram, strict event-attribute sanitation and CSP.");
} finally { await browser.close(); }
