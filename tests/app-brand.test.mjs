import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BRAND } from "../src/brand.ts";

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");

test("entry page and install identity agree before JavaScript loads", () => {
  const html = read("../index.html");
  const meta = (key, prop = "name") => {
    const tag = html.match(new RegExp(`<meta ${prop}="${key}" content="([^"]+)"`));
    assert.ok(tag, key);
    return tag[1];
  };
  assert.equal(html.match(/<title>([^<]+)<\/title>/)?.[1], BRAND.name);
  assert.equal(meta("apple-mobile-web-app-title"), BRAND.name);
  assert.equal(meta("og:title", "property"), BRAND.name);
  assert.equal(meta("description"), BRAND.description);
  assert.equal(meta("og:description", "property"), BRAND.description);
});

test("the signed-out illustration has no scene, media downloads or mock actions", () => {
  const hero = read("../src/SharedSurfaceHero.tsx");
  assert.match(hero, /as="figcaption"/);
  assert.match(hero, /Example workspace/);
  assert.doesNotMatch(hero, /\b(?:import\s*\(|fetch\s*\(|useEffect|canvas|iframe|video|button|onClick|src=)|cortex-hero\//);
});

test("landing describes session checks without claiming all routes require a session", () => {
  const landing = read("../src/Landing.tsx");
  assert.match(landing, /session checks for private workspace routes/);
  assert.doesNotMatch(landing, /routes behind a session/);
});

test("shown export filenames and new authenticator enrollment are rebranded without changing archive identifiers", () => {
  const api = read("../src/api.ts");
  const owner = read("../src/OwnerApp.tsx");
  const backend = read("../rustpad-server/src/workspace/mod.rs");
  assert.match(api, /nodarc-export-/);
  assert.match(api, /nodarc-org-/);
  assert.match(owner, /nodarc-export-YYYY-MM-DD\.zip/);
  assert.match(backend, /nodarc-export\.zip/);
  assert.match(backend, /nodarc-org-export\.zip/);
  assert.match(backend, /"cortex_export": group_pins::archive_version/);
  assert.match(read("../rustpad-server/src/auth.rs"), /TOTP_ISSUER: &str = "Nodarc"/);
});
