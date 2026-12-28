import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const file = (path) => readFile(new URL("../" + path, import.meta.url), "utf8");

test("the shared Caddyfile uses embedded loopback by default and production Compose app DNS", async () => {
  const [caddy, compose, entrypoint] = await Promise.all([file("Caddyfile"), file("docker-compose.prod.yml"), file("docker-entrypoint.sh")]);
  assert.match(caddy, /^\s*reverse_proxy\s+\{\$CORTEX_UPSTREAM:127\.0\.0\.1:3030\}\s*$/m);
  const [, app, proxy] = compose.match(/\n  nodarc-app:\n([\s\S]*?)\n  nodarc-proxy:\n([\s\S]*?)\nvolumes:/u);
  assert.match(proxy, /^\s*- CORTEX_UPSTREAM=nodarc-app:3030\s*$/m);
  assert.match(proxy, /^\s*depends_on:\n\s*- nodarc-app\s*$/m);
  assert.doesNotMatch(app, /^\s*ports:/m); // app is private, only Caddy listens publicly
  assert.match(app, /^\s*- COOKIE_SECURE=1\s*$/m);
  const direct = entrypoint.replace(/^\s*#.*$/gm, "");
  assert.match(direct, /if \[ -z "\$\{DOMAIN:-\}" \] \|\| \{ \[ -n "\$\{OWNER_2FA_RESET:-\}" \] && \[ "\$OWNER_2FA_RESET" != 0 \]; \}; then\s*if \[ "\$\$" -eq 1 \]; then\s*exec tini -- \.\/rustpad-server\s*fi\s*exec \.\/rustpad-server\s*fi\s*export COOKIE_SECURE=/);
  assert.match(entrypoint, /export COOKIE_SECURE="\$\{COOKIE_SECURE:-1\}"/);
  assert.match(entrypoint, /\.\/rustpad-server &\s*\n\s*backend_pid=\$!/);
  assert.match(entrypoint, /caddy run --config \/etc\/caddy\/Caddyfile --adapter caddyfile &\s*\n\s*proxy_pid=\$!/);
  assert.doesNotMatch(entrypoint, /exec caddy run/);
});

test("local and dev ports remain loopback-only and dev installs the checked-in npm lock", async () => {
  const local = await file("docker-compose.yml");
  const dev = await file("docker-compose.dev.yml");
  assert.match(local, /- target: 3030\n\s+published: "\$\{NODARC_HTTP_PORT:-3030\}"\n\s+host_ip: 127\.0\.0\.1\n\s+protocol: tcp/);
  assert.match(local, /^name: nodarc-local$/m);
  assert.match(local, /- nodarc-data:\/data/);
  for (const port of [3030, 5173]) assert.ok(dev.includes(`"127.0.0.1:${port}:${port}"`));
  assert.match(dev, /command: sh -c "npm ci && npm run dev"/);
  assert.doesNotMatch(dev, /npm run wasm:dev/);
});
