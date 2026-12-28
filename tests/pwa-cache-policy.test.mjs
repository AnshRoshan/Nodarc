import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { apiNavigation, publicWallpaperRequest } from "../src/pwaCachePolicy.ts";

const match = (path, options = {}) => publicWallpaperRequest({
  url: new URL(path, "https://fixture.invalid"),
  sameOrigin: true,
  request: { method: "GET", destination: "image" },
  ...options,
});

test("wallpaper runtime cache is restricted to the three shipped origin assets", () => {
  for (const name of ["midnight", "twilight", "watercolor"]) {
    assert.equal(match(`/wallpaper-${name}.jpg`), true);
  }
  for (const path of [
    "/api/wallpaper-midnight.jpg", "/files/wallpaper-midnight.jpg",
    "/wallpaper-midnight.jpg?q=private", "/wallpaper-private.jpg",
    "/api/files/7/raw", "/wallpaper-midnight.jpg/extra",
  ]) assert.equal(match(path), false, path);
  assert.equal(match("https://foreign.invalid/wallpaper-midnight.jpg", { sameOrigin: false }), false);
  assert.equal(match("/wallpaper-midnight.jpg", { request: { method: "POST", destination: "image" } }), false);
  assert.equal(match("/wallpaper-midnight.jpg", { request: { method: "GET", destination: "document" } }), false);
});

test("serialized Workbox matcher remains closure-free and API navigation never falls back", () => {
  const workerMatch = vm.runInNewContext(`(${publicWallpaperRequest.toString()})`);
  const args = { url: new URL("https://fixture.invalid/wallpaper-midnight.jpg"), sameOrigin: true,
    request: { method: "GET", destination: "image" } };
  assert.equal(workerMatch(args), true);
  assert.equal(workerMatch({ ...args, sameOrigin: false }), false);
  for (const path of ["/api", "/api?x=1", "/api/", "/api/files/3/raw"]) assert.equal(apiNavigation.test(path), true);
  for (const path of ["/", "/project", "/api-notes"]) assert.equal(apiNavigation.test(path), false);
});

test("activating the new worker retires only the previous dedicated runtime cache", async () => {
  const removed = [];
  let listener;
  const self = {
    addEventListener(type, fn) { assert.equal(type, "activate"); listener = fn; },
    caches: { async delete(name) { removed.push(name); return true; } },
  };
  vm.runInNewContext(readFileSync(new URL("../public/retire-legacy-wallpaper-cache.js", import.meta.url), "utf8"), { self });
  let work;
  listener({ waitUntil(promise) { work = promise; } });
  await work;
  assert.deepEqual(removed, ["wallpapers"]);
});
