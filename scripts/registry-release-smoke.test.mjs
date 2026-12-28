import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerSandbox, imageReference, requestLoopback, runRegistrySmoke } from "./registry-release-smoke.mjs";

const digest = `sha256:${"a".repeat(64)}`;
const ref = `ghcr.io/anshroshan/nodarc@${digest}`;
const id = `sha256:${"b".repeat(64)}`;
const ids = ["c", "d", "1", "2"].map(x => x.repeat(64));
const nonce = "e".repeat(32);
const password = "f".repeat(48);
const volume = "nodarc-registry-smoke-" + nonce;
const directVolume = volume + "-direct";
const marker = "org.nodarc.registry-smoke";
const fixture = "nodarc-registry-fixture";
const options = { random: (size) => size === 16 ? nonce : password, sleep: () => assert.fail("unexpected retry") };

function harness({
  badImage, daemon = "linux/x86_64", engine = "28.0.1", unauthenticated = false, extant = false,
  volumeMetadata, badId, badSecondLogin = false, badCleanup = false,
  requestedBinding, activeBinding, directStopStatus = 143, badDirectSecondLogin = false,
} = {}) {
  const calls = [], httpCalls = [];
  const volumes = new Map(extant ? [[volume, {}]] : []);
  let created = 0;
  const containers = new Map();
  const owners = new Map();
  const ok = (stdout = "") => ({ status: 0, stdout });
  const fail = { status: 1, stdout: "", stderr: "DO NOT EXPOSE TOOL OUTPUT" };

  function run(args, opts = {}) {
    calls.push(args);
    if (args[0] === "info") return ok(daemon);
    if (args[0] === "version") {
      assert.deepEqual(args, ["version", "--format", "{{.Server.Version}}"]);
      return ok(engine);
    }
    if (args[0] === "image") {
      if (args[1] === "pull") {
        assert.deepEqual(args, ["image", "pull", "--platform", "linux/amd64", ref]);
        assert.equal(opts.password, undefined);
        return unauthenticated ? fail : ok();
      }
      assert.deepEqual(args, ["image", "inspect", "--format", "{{json .}}", ref]);
      return ok(JSON.stringify({ Id: id, Os: "linux", Architecture: "amd64", RepoDigests: [ref], Config: { Env: [], Volumes: null }, ...badImage }));
    }
    if (args[0] === "volume") {
      const name = args.at(-1);
      assert.ok([volume, directVolume].includes(name));
      if (args[1] === "inspect") return volumes.has(name) ? ok(JSON.stringify({
        Name: name, Driver: "local", Scope: "local", Options: null,
        Labels: { [marker]: nonce }, ...volumeMetadata,
      })) : fail;
      if (args[1] === "create") {
        assert.deepEqual(args, ["volume", "create", "--driver", "local", "--label", marker + "=" + nonce, name]);
        assert.equal(volumes.has(name), false);
        volumes.set(name, {});
        return ok(name);
      }
      assert.deepEqual(args, ["volume", "rm", name]);
      assert.equal(containers.size, 0);
      if (badCleanup) return fail;
      volumes.delete(name);
      return ok();
    }
    if (args[0] === "container") {
      if (args[1] === "create") {
        assert.equal(containers.size, 0);
        assert.equal(args.at(-1), id);
        const direct = created >= 2;
        const name = direct ? directVolume : volume;
        assert.equal(volumes.has(name), true);
        assert.deepEqual(args.slice(0, 14), [
          "container", "create", "--pull", "never", "--network", direct ? "bridge" : "none", "--platform", "linux/amd64",
          "--mount", "type=volume,source=" + name + ",target=/data", "--label", marker + "=" + nonce,
          ...(direct ? ["--publish", "127.0.0.1::3030"] : ["--env", "DOMAIN=http://127.0.0.1:8080"]),
        ]);
        const cid = ids[created++];
        if (created % 2 === 1) {
          assert.deepEqual(args.slice(14, -1), ["--env", "ADMIN_USERNAME=" + fixture, "--env", "ADMIN_PASSWORD"]);
          assert.equal(opts.password, password);
          owners.set(name, { email: fixture, password });
        } else {
          assert.deepEqual(args.slice(14, -1), []);
          assert.deepEqual(opts, {});
          assert.ok(owners.has(name), "same-volume synthetic owner persists");
        }
        if (badId) return ok(badId);
        containers.set(cid, { state: "new", name, direct, port: 32000 + created });
        return ok(cid);
      }
      const cid = args.at(-1);
      assert.ok(containers.has(cid));
      const current = containers.get(cid);
      if (args[1] === "start") current.state = "running";
      else if (args[1] === "stop") current.state = "exited";
      else if (args[1] === "inspect") {
        const format = args[3];
        if (format === "{{json .HostConfig.PortBindings}}") {
          assert.ok(current.direct && current.state === "new");
          return ok(JSON.stringify(requestedBinding ?? { "3030/tcp": [{ HostIp: "127.0.0.1", HostPort: "" }] }));
        }
        if (format === "{{json .NetworkSettings.Ports}}") {
          assert.ok(current.direct && current.state === "running");
          return ok(JSON.stringify(activeBinding ?? {
            "80/tcp": null, "443/tcp": null, "3030/tcp": [{ HostIp: "127.0.0.1", HostPort: String(current.port) }],
          }));
        }
        assert.equal(format, "{{.State.Status}}/{{.State.ExitCode}}");
        return ok(current.state + "/" + (current.direct ? directStopStatus : 143));
      } else if (args[1] === "rm") {
        assert.equal(current.state, "exited");
        containers.delete(cid);
      } else assert.fail("unexpected Docker mutation");
      return ok();
    }
    assert.equal(args[0], "exec");
    const cid = args[1] === "-i" ? args[2] : args[1];
    const current = containers.get(cid);
    assert.equal(current.state, "running");
    assert.ok(!args.some((arg) => arg.includes(password)));
    if (current.direct) {
      assert.equal(args.at(-1), "test -s /data/authpad.db");
      assert.equal(opts.input, undefined, "direct login is not executed inside the container");
      return ok();
    }
    assert.ok(args.at(-1).includes("http://127.0.0.1:8080/"));
    if (!opts.input) return ok();
    const owner = owners.get(current.name);
    assert.deepEqual(JSON.parse(opts.input), owner);
    if (cid === ids[1] && badSecondLogin) return fail;
    return ok(JSON.stringify({ email: owner.email, role: "root" }));
  }
  async function http(port, input) {
    const current = [...containers.values()].find(c => c.direct && c.state === "running" && c.port === port);
    assert.ok(current, "Only the verified current direct Docker binding may be contacted");
    httpCalls.push({ port, login: input !== undefined });
    if (input === undefined) return { status: 200, body: '<div id="root"></div>' };
    assert.deepEqual(JSON.parse(input), owners.get(current.name));
    if (badDirectSecondLogin && port === 32004) return { status: 401, body: "DO NOT EXPOSE HTTP OUTPUT" };
    return { status: 200, body: JSON.stringify({ email: fixture, role: "root" }) };
  }
  const smoke = (input = digest) => runRegistrySmoke(input, run, { ...options, http });
  return { calls, httpCalls, smoke, containers, volumeExists: () => volumes.size !== 0 };
}

test("requires a digest and binds it to the single official repository", async () => {
  assert.equal(imageReference(digest), ref);
  for (const bad of [undefined, "latest", ref, digest + "\n", digest + " ", digest.toUpperCase(), "-h",
    "ghcr.io/another/repo@" + digest, "sha256:" + "a".repeat(63), "sha512:" + "a".repeat(64)]) {
    await assert.rejects(runRegistrySmoke(bad, () => assert.fail("Docker called")), /only a lowercase sha256/);
  }
});

test("uses a private empty Docker config and no inherited credential paths or variables", () => {
  const directory = mkdtempSync(join(tmpdir(), "registry-smoke-test-"));
  try {
    const { flags, environment } = dockerSandbox(directory, {
      DOCKER_AUTH_CONFIG: '{"auths":{"ghcr.io":{"auth":"not-a-fixture"}}}',
      GH_TOKEN: "do-not-inherit", HOME: "/other-home", PATH: "/with-credential-helper",
      HTTP_PROXY: "omit-me", DOCKER_CONFIG: "/previous-config",
    });
    assert.deepEqual(flags, ["--config", join(directory, "config"), "--host", "unix:///var/run/docker.sock"]);
    assert.deepEqual(environment, {
      DOCKER_CONFIG: join(directory, "config"), HOME: join(directory, "home"), PATH: join(directory, "empty-bin"),
    });
    assert.deepEqual(JSON.parse(readFileSync(join(directory, "config/config.json"), "utf8")), { auths: {} });
    for (const hostile of [{ DOCKER_HOST: "tcp://example.invalid:2375" }, { DOCKER_CONTEXT: "other" }]) {
      assert.throws(() => dockerSandbox(directory, hostile), /standard local Docker socket/);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("fails before any container or volume on non-amd64 daemon, older engine, pull failure or unexpected image", async () => {
  for (const [mode, error] of [
    [{ daemon: "linux/aarch64" }, /linux\/amd64 daemon/],
    [{ engine: "27.5.1" }, /Docker Engine 28 or newer/],
    [{ engine: "28.0.0-rc.1" }, /Docker Engine 28 or newer/],
    [{ unauthenticated: true }, /Anonymous digest pull failed/],
    [{ badImage: { RepoDigests: [] } }, /did not match the published digest/],
    [{ badImage: { RepoDigests: ref } }, /did not match the published digest/],
    [{ badImage: { Architecture: "arm64" } }, /did not match the published digest/],
    [{ badImage: { Config: { Env: ["DOMAIN=example.invalid"] } } }, /unexpected fixture-default/],
    [{ badImage: { Config: { Env: ["ADMIN_PASSWORD=do-not-disclose"] } } }, /unexpected fixture-default/],
    [{ badImage: { Config: { Env: [], Volumes: { "/unexpected": {} } } } }, /unexpected volumes/],
  ]) {
    const h = harness(mode);
    await assert.rejects(h.smoke(), error);
    assert.ok(h.calls.every((args) => ["info", "version", "image"].includes(args[0])));
  }
});

test("bootstraps and recreates both Caddy and direct host-loopback modes without bootstrap env", async () => {
  const h = harness();
  assert.equal(await h.smoke(), ref);
  assert.deepEqual(h.calls.filter((a) => a[0] === "container" && a[1] === "rm").map((a) => a.at(-1)), ids);
  assert.deepEqual(h.calls.filter(a => a[0] === "volume" && a[1] === "create").map(a => a.at(-1)), [volume, directVolume]);
  assert.deepEqual(h.httpCalls, [
    { port: 32003, login: false }, { port: 32003, login: true },
    { port: 32004, login: false }, { port: 32004, login: true },
  ]);
  assert.equal(h.calls.filter(a => a[0] === "image" && a[1] === "pull").length, 1);
  assert.equal(h.containers.size, 0);
  assert.equal(h.volumeExists(), false);
  assert.ok(h.calls.every((a) => !a.some((arg) => arg.includes(password))));
});

test("does not mount or delete a pre-existing or unowned volume", async () => {
  for (const mode of [{ extant: true }, { volumeMetadata: { Labels: {} } }, { volumeMetadata: { Options: { device: "/" } } }]) {
    const h = harness(mode);
    await assert.rejects(h.smoke(), /already exists|unowned or non-disposable/);
    assert.ok(h.calls.every((a) => a[0] !== "container" && a[1] !== "rm"));
  }
});

test("does not target an unknown container if Docker did not report an exact ID", async () => {
  const h = harness({ badId: "untrusted-name" });
  await assert.rejects(h.smoke(), /exact fixture container ID/);
  assert.ok(!h.calls.some((a) => a[0] === "container" && a[1] === "rm"));
});

test("keeps failure output generic and cleans the exact resources after second-login failure", async () => {
  const h = harness({ badSecondLogin: true });
  await assert.rejects(h.smoke(), {
    message: "Signing in to the synthetic owner account failed.",
  });
  assert.equal(h.containers.size, 0);
  assert.equal(h.volumeExists(), false);
});

test("cleanup failure cannot be mistaken for passed smoke", async () => {
  const h = harness({ badCleanup: true });
  await assert.rejects(h.smoke(), /cleanup did not complete/);
});

test("rejects unsafe or absent direct mappings before sending any host request", async () => {
  const mapping = (HostIp, HostPort) => ({ "3030/tcp": [{ HostIp, HostPort }] });
  for (const mode of [
    { requestedBinding: mapping("0.0.0.0", "") },
    { requestedBinding: mapping("127.0.0.1", "3030") },
    { activeBinding: { "3030/tcp": null } },
    { activeBinding: mapping("::", "32003") },
    { activeBinding: mapping("127.0.0.1", "65536") },
    { activeBinding: { ...mapping("127.0.0.1", "32003"), "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "80" }] } },
    { activeBinding: { "3030/tcp": [{ HostIp: "127.0.0.1", HostPort: "32003" }, { HostIp: "::1", HostPort: "32003" }] } },
  ]) {
    const h = harness(mode);
    await assert.rejects(h.smoke(), /fixture must|valid direct fixture port/);
    assert.equal(h.httpCalls.length, 0);
    assert.equal(h.containers.size, 0);
    assert.equal(h.volumeExists(), false);
    if (mode.requestedBinding) {
      assert.ok(!h.calls.some(a => a[0] === "container" && a[1] === "start" && a.at(-1) === ids[2]));
    }
  }
});

test("direct restore login failure and forced termination are not reported as release success", async () => {
  const loginFailure = harness({ badDirectSecondLogin: true });
  await assert.rejects(loginFailure.smoke(), { message: "Signing in via direct host loopback failed." });
  assert.equal(loginFailure.containers.size, 0);
  assert.equal(loginFailure.volumeExists(), false);
  const forced = harness({ directStopStatus: 137 });
  await assert.rejects(forced.smoke(), /without forced termination/);
  assert.equal(forced.containers.size, 0);
  assert.equal(forced.volumeExists(), false);
  const clean = harness({ directStopStatus: 0 });
  assert.equal(await clean.smoke(), ref);
});

test("host HTTP helper contacts only its numeric loopback port and never follows redirects", async (t) => {
  const seen = [];
  let redirect = false;
  let oversized = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ path: req.url, method: req.method, body: Buffer.concat(chunks).toString("utf8") });
    if (redirect) { res.writeHead(302, { Location: "/not-followed" }); return res.end(); }
    if (oversized) return res.end("x".repeat(2 * 1024 * 1024 + 1));
    res.end(req.url === "/api/login" ? JSON.stringify({ email: fixture, role: "root" }) : '<div id="root"></div>');
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  assert.equal((await requestLoopback(port)).status, 200);
  const input = JSON.stringify({ email: fixture, password });
  assert.equal((await requestLoopback(port, input)).status, 200);
  redirect = true;
  assert.deepEqual(await requestLoopback(port), { status: 302, body: "" });
  assert.deepEqual(seen, [
    { path: "/", method: "GET", body: "" },
    { path: "/api/login", method: "POST", body: input },
    { path: "/", method: "GET", body: "" },
  ]);
  redirect = false;
  oversized = true;
  assert.deepEqual(await requestLoopback(port), { status: 0, body: "" });
  for (const invalid of [0, 80, 65536, "http://example.invalid", 3030.5]) {
    assert.throws(() => requestLoopback(invalid), /Invalid direct fixture port/);
  }
});

test("workflow is manual and read-only on the official main, without registry login", () => {
  const yml = readFileSync(new URL("../.github/workflows/registry-release-smoke.yml", import.meta.url), "utf8");
  assert.match(yml, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(yml, /^  (push|pull_request|schedule):|secrets\.|login-action|packages: write|pull_request_target/mi);
  assert.match(yml, /github\.repository == 'AnshRoshan\/Nodarc' && github\.ref == 'refs\/heads\/main'/);
  assert.match(yml, /github\.repository != 'AnshRoshan\/Nodarc' \|\| github\.ref != 'refs\/heads\/main'[\s\S]+exit 1/);
  assert.match(yml, /\npermissions:\n  contents: read/);
  assert.match(yml, /persist-credentials: false/);
  assert.match(yml, /run: node scripts\/registry-release-smoke\.mjs "\$RELEASE_DIGEST"/);
});
