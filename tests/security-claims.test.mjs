import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("public chat and backup copy describes the actual server trust boundary", () => {
  const landing = read("src/Landing.tsx");
  const login = read("src/Login.tsx");
  const all = landing + login;
  assert.doesNotMatch(all, /server stores ciphertext|encrypted ZIP backup|before the server ever sees them|sealed on this device|Zero anonymous routes/);
  assert.match(landing, /server decrypts and stores message text/);
  assert.match(login, /Not end-to-end encryption/);
  assert.match(landing, /ZIP backup with sensitive, unencrypted content/);
  assert.match(landing, /plain HTTP only on local loopback/);
});

test("storage surfaces distinguish configured object sealing from full encryption", () => {
  const owner = read("src/OwnerApp.tsx");
  const settings = read("src/Settings.tsx");
  const readme = read("README.md");
  const deploy = read("DEPLOY.md");
  assert.match(owner, /File-object sealing/);
  assert.match(owner, /key or the write is refused/);
  assert.match(owner, /Legacy unsealed[\s\S]+chat messages and document text are not covered/);
  assert.match(settings, /sealed or refused; legacy data may be unsealed/);
  assert.match(readme, /not end-to-end\s+encryption\*\* or post-quantum cryptography/);
  assert.match(readme, /Application ZIP exports contain sensitive\s+plaintext content/);
  assert.match(readme, /seals new binary upload and chat attachment objects or refuses/);
  assert.match(deploy, /failed object\s+writes refuse the operation rather than store plaintext/);
  assert.match(deploy, /Cross-organization binary copies, moves and workspace merges\/reparenting/);
  assert.doesNotMatch(readme + deploy + owner + settings, /fallback writes|directory logs a warning and stays inline|storage failures may leave unsealed/);
  assert.match(deploy, /Row deletion is logical deletion, not a secure erasure guarantee/);
});
