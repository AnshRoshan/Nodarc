import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  boardFontAssets,
  boardFontPrefix,
  defaultBoardFonts,
} from "./board-font-assets.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
test("build emits only seven hash-verified, unmodified Excalifont subsets", () => {
  const plugin = boardFontAssets();
  plugin.configResolved({ root });
  const emitted = [];
  plugin.generateBundle.call({
    emitFile(asset) {
      emitted.push(asset);
    },
  });
  assert.equal(emitted.length, 7);
  assert.equal(new Set(emitted.map((a) => a.fileName)).size, 7);
  assert.equal(
    emitted.reduce((n, a) => n + a.source.length, 0),
    64768,
  );
  for (const asset of emitted) {
    assert.equal(asset.type, "asset");
    assert.match(
      asset.fileName,
      /^board-assets\/fonts\/Excalifont\/Excalifont-Regular-[0-9a-f]{32}\.woff2$/,
    );
    assert.equal(asset.source.subarray(0, 4).toString("ascii"), "wOF2");
  }
  // Exact upstream face descriptor's copyright, credits and complete OFL.
  const notice = readFileSync(
    new URL("../public/licenses/excalifont-0.18.1-OFL.txt", import.meta.url),
  );
  assert.equal(
    createHash("sha256").update(notice).digest("hex"),
    "4624d56694f3a02be2b6302965ebd1fc4b412879a286270e31b7f6f76730480a",
  );
});
test("development serves the same bytes for GET and HEAD, never arbitrary paths", () => {
  let handler;
  boardFontAssets().configureServer({
    config: { root },
    middlewares: {
      use(fn) {
        handler = fn;
      },
    },
  });
  const request = (method, url) => {
    const result = {
      statusCode: 200,
      headers: {},
      next: false,
      setHeader(k, v) {
        this.headers[k] = v;
      },
      end(bytes) {
        this.body = bytes;
      },
    };
    handler({ method, url }, result, () => {
      result.next = true;
    });
    return result;
  };
  const [name, bytes] = defaultBoardFonts(root).entries().next().value;
  const get = request("GET", "/" + name + "?v=fixture");
  assert.deepEqual(get.body, bytes);
  assert.equal(get.headers["Content-Type"], "font/woff2");
  const head = request("HEAD", "/" + name);
  assert.equal(head.body, undefined);
  assert.equal(head.headers["Content-Length"], bytes.length);
  for (const tail of ["unknown.woff2", "../../package.json", "%2e%2e/secret"]) {
    assert.equal(request("GET", "/" + boardFontPrefix + tail).statusCode, 404);
  }
  assert.equal(request("GET", "/api/files/1/raw").next, true);
  assert.equal(request("POST", "/" + name).next, true);
});
