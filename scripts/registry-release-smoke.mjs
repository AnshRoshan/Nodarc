import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { isReleaseRepository, releaseImage } from "./release-identity.mjs";
const socket = "unix:///var/run/docker.sock";
const platform = "linux/amd64";
const marker = "org.nodarc.registry-smoke";
const fixture = "nodarc-registry-fixture";
const idPattern = /^[a-f0-9]{64}$/;
const imagePattern = /^sha256:[a-f0-9]{64}$/;
const ready = 'test -s /data/authpad.db && wget -q -T 3 -O - http://127.0.0.1:8080/ | grep -q \'id="root"\'';
const login = 'umask 077; request=$(mktemp); trap \'rm -f "$request"\' EXIT; cat > "$request"; wget -q -T 5 -O - --header="Content-Type: application/json" --post-file="$request" http://127.0.0.1:8080/api/login';

export function imageReference(digest) {
  if (typeof digest !== "string" || digest.length !== 71 || !imagePattern.test(digest)) {
    throw new Error("Provide only a lowercase sha256 digest from the verified public release.");
  }
  return `${releaseImage}@${digest}`;
}

function json(value, stage) {
  try { return JSON.parse(value); }
  catch { throw new Error(`${stage}: unexpected response.`); }
}

function expect(actual, message) {
  if (!actual) throw new Error(message);
}

export function dockerSandbox(directory, ambient = process.env) {
  expect(!ambient.DOCKER_CONTEXT && (!ambient.DOCKER_HOST || ambient.DOCKER_HOST === socket),
    "The release smoke requires the standard local Docker socket.");
  const config = join(directory, "config");
  const home = join(directory, "home");
  const bin = join(directory, "empty-bin");
  for (const path of [config, home, bin]) mkdirSync(path, { mode: 0o700 });
  writeFileSync(join(config, "config.json"), '{"auths":{}}\n', { mode: 0o600 });
  // Do not inherit credentials, proxies, selected contexts, or a PATH that
  // permits Docker's automatic platform credential-helper discovery.
  const environment = { DOCKER_CONFIG: config, HOME: home, PATH: bin };
  return { flags: ["--config", config, "--host", socket], environment };
}

function dockerExecutable(path) {
  for (const directory of (path ?? "").split(delimiter).filter(Boolean)) {
    const file = resolve(directory, "docker");
    try { accessSync(file, constants.X_OK); return file; } catch { /* next */ }
  }
  throw new Error("Docker CLI is not installed.");
}

// Docker's documented loopback-publish isolation was fixed in Engine 28.
function modernEngine(version) {
  const match = /^(\d+)\.\d+\.\d+(?:\+[A-Za-z0-9.-]+)?$/.exec(version);
  const major = match && Number(match[1]);
  return Number.isSafeInteger(major) && major >= 28;
}

function directBinding(ports, started) {
  expect(ports && typeof ports === "object" && !Array.isArray(ports),
    "Docker did not report the direct fixture port mapping.");
  const mappings = Object.entries(ports).filter(([, value]) => value !== null);
  expect(mappings.length === 1 && mappings[0][0] === "3030/tcp" &&
    Array.isArray(mappings[0][1]) && mappings[0][1].length === 1 &&
    mappings[0][1][0]?.HostIp === "127.0.0.1",
  "The direct fixture must have exactly one IPv4 loopback port mapping.");
  const hostPort = mappings[0][1][0].HostPort;
  if (!started) {
    expect(hostPort === "" || hostPort === "0", "The direct fixture must use a Docker-allocated port.");
    return;
  }
  expect(typeof hostPort === "string" && /^[1-9][0-9]{3,4}$/.test(hostPort) &&
    Number(hostPort) >= 1024 && Number(hostPort) <= 65535,
  "Docker did not allocate a valid direct fixture port.");
  return Number(hostPort);
}

// The caller can select only one inspected numeric loopback port; never a
// hostname, redirect, proxy, credential helper or arbitrary path. Keep the
// entire request/response bounded and never print its body or headers.
export function requestLoopback(port, input) {
  expect(Number.isInteger(port) && port >= 1024 && port <= 65535,
    "Invalid direct fixture port.");
  const signingIn = input !== undefined;
  return new Promise((resolve) => {
    let requestHandle;
    let timer;
    let settled = false;
    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      requestHandle?.destroy();
      resolve(result);
    }
    const failure = () => finish({ status: 0, body: "" });
    requestHandle = request({
      hostname: "127.0.0.1", port, path: signingIn ? "/api/login" : "/",
      method: signingIn ? "POST" : "GET", agent: false,
      headers: signingIn ? {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(input),
      } : {},
    }, (response) => {
      if (response.statusCode !== 200) {
        finish({ status: response.statusCode, body: "" });
        return;
      }
      const chunks = [];
      let bytes = 0;
      response.on("data", (chunk) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) failure();
        else chunks.push(chunk);
      });
      response.once("aborted", failure);
      response.once("error", failure);
      response.once("end", () => finish({ status: 200, body: Buffer.concat(chunks).toString("utf8") }));
    });
    requestHandle.once("error", failure);
    timer = setTimeout(failure, signingIn ? 10_000 : 5_000);
    requestHandle.end(input);
  });
}

// Invoke only on a disposable runner, after the publisher has verified
// this exact immutable digest is public. The script never logs Docker or HTTP
// output. The direct check uses the runner's normal bridge with an IPv4-only
// loopback publication; unlike the Caddy case it does not claim no egress.
export async function runRegistrySmoke(digest, run, {
  random = (bytes) => randomBytes(bytes).toString("hex"),
  sleep = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000),
  http = requestLoopback,
} = {}) {
  const ref = imageReference(digest);
  const nonce = random(16);
  const password = random(24);
  expect(/^[a-f0-9]{32}$/.test(nonce) && nonce.length === 32 &&
    /^[a-f0-9]{48}$/.test(password) && password.length === 48, "Invalid synthetic fixture.");

  function command(stage, args, options) {
    const result = run(args, options);
    if (result.status !== 0) throw new Error(stage + " failed.");
    return result.stdout.trim();
  }

  const host = command("Inspecting runner platform", ["info", "--format", "{{.OSType}}/{{.Architecture}}"]);
  expect(host === "linux/x86_64" || host === platform, "The release smoke requires a linux/amd64 daemon.");
  const serverVersion = command("Inspecting Docker Engine version", ["version", "--format", "{{.Server.Version}}"]);
  expect(modernEngine(serverVersion), "The loopback release smoke requires stable Docker Engine 28 or newer.");
  command("Anonymous digest pull", ["image", "pull", "--platform", platform, ref], { timeout: 300_000 });
  const image = json(command("Inspecting pulled image", ["image", "inspect", "--format", "{{json .}}", ref]), "Pulled image");
  expect(imagePattern.test(image?.Id ?? "") && image.Id.length === 71 && image.Os === "linux" &&
    image.Architecture === "amd64" && Array.isArray(image.RepoDigests) && image.RepoDigests.includes(ref),
  "The pulled image did not match the published digest and platform.");
  // A baked-in domain could enable external HTTPS traffic in the direct
  // case; a baked-in bootstrap password defeats the no-bootstrap recreate.
  // Do not print the image's environment even on failure.
  const imageEnv = image.Config?.Env;
  expect(Array.isArray(imageEnv) && imageEnv.every(value => typeof value === "string" &&
    !/^(DOMAIN|ADMIN_USERNAME|ADMIN_PASSWORD)=.+/s.test(value)),
  "The published image has unexpected fixture-default environment configuration.");
  expect(Object.keys(image.Config?.Volumes ?? {}).every(path => path === "/data"),
    "The published image declares unexpected volumes.");

  async function exercise(direct) {
    // A fresh volume per mode proves the actual direct first-run path, not
    // merely direct login to a volume bootstrapped by the Caddy fixture.
    const volume = "nodarc-registry-smoke-" + nonce + (direct ? "-direct" : "");
    const inspectVolume = ["volume", "inspect", "--format", "{{json .}}", volume];
    const ownedVolume = (value) => value?.Name === volume && value.Driver === "local" &&
      value.Scope === "local" && Object.keys(value.Options ?? {}).length === 0 && value.Labels?.[marker] === nonce;
    expect(run(inspectVolume).status !== 0, "The generated fixture volume already exists.");
    let volumeAttempted = false;
    let container;

    function stopAndRemove() {
      command("Stopping fixture container", ["container", "stop", "--time", "15", container], { timeout: 25_000 });
      const state = command("Checking fixture shutdown", [
        "container", "inspect", "--format", "{{.State.Status}}/{{.State.ExitCode}}", container,
      ]);
      expect(state === "exited/143" || (direct && state === "exited/0"),
        "The fixture did not exit on TERM without forced termination.");
      command("Removing fixture container", ["container", "rm", container]);
      container = undefined;
    }

    async function boot(first) {
      const args = [
        "container", "create", "--pull", "never", "--network", direct ? "bridge" : "none", "--platform", platform,
        "--mount", "type=volume,source=" + volume + ",target=/data",
        "--label", marker + "=" + nonce,
      ];
      if (direct) args.push("--publish", "127.0.0.1::3030");
      else args.push("--env", "DOMAIN=http://127.0.0.1:8080");
      if (first) args.push("--env", "ADMIN_USERNAME=" + fixture, "--env", "ADMIN_PASSWORD");
      const created = command("Creating fixture container", [...args, image.Id], first ? { password } : {});
      expect(created.length === 64 && idPattern.test(created), "Docker did not return an exact fixture container ID.");
      container = created;
      if (direct) directBinding(json(command("Checking requested direct binding", [
        "container", "inspect", "--format", "{{json .HostConfig.PortBindings}}", container,
      ]), "Requested binding"), false);
      command("Starting fixture container", ["container", "start", container]);
      const hostPort = direct ? directBinding(json(command("Checking active loopback binding", [
        "container", "inspect", "--format", "{{json .NetworkSettings.Ports}}", container,
      ]), "Active binding"), true) : undefined;

      const bootDeadline = performance.now() + 60_000;
      for (let i = 0; i < 30; i++) {
        let served;
        if (direct) {
          const page = await http(hostPort);
          served = page.status === 200 && page.body.includes('id="root"') &&
            run(["exec", container, "/bin/sh", "-ec", "test -s /data/authpad.db"], { timeout: 5_000 }).status === 0;
        } else {
          served = run(["exec", container, "/bin/sh", "-ec", ready], { timeout: 5_000 }).status === 0;
        }
        if (served) break;
        if (i === 29 || performance.now() >= bootDeadline) {
          throw new Error("The fixture did not serve the app with a populated database.");
        }
        await sleep();
      }
      const input = JSON.stringify({ email: fixture, password });
      let body;
      if (direct) {
        const response = await http(hostPort, input);
        expect(response.status === 200, "Signing in via direct host loopback failed.");
        body = response.body;
      } else {
        body = command("Signing in to the synthetic owner account", [
          "exec", "-i", container, "/bin/sh", "-ec", login,
        ], { input, timeout: 10_000 });
      }
      const owner = json(body, "Fixture login");
      expect(owner?.email === fixture && owner.role === "root", "The synthetic owner sign-in did not match.");
    }

    let failure;
    try {
      volumeAttempted = true;
      command("Creating fixture volume", ["volume", "create", "--driver", "local", "--label", marker + "=" + nonce, volume]);
      expect(ownedVolume(json(command("Checking fixture volume", inspectVolume), "Fixture volume")),
        "Refusing to use an unowned or non-disposable volume.");
      await boot(true);
      stopAndRemove();
      // This container has neither bootstrap environment variable. The same
      // owner can sign in only if its SQLite data survived container replacement.
      await boot(false);
      stopAndRemove();
    } catch (error) {
      failure = error;
    } finally {
      let cleanupFailed = false;
      const cleanup = () => {
        if (container) {
          run(["container", "stop", "--time", "15", container], { timeout: 25_000 });
          if (run(["container", "rm", container]).status !== 0) cleanupFailed = true;
        }
        if (volumeAttempted) {
          const inspected = run(inspectVolume);
          if (inspected.status !== 0 || !ownedVolume(json(inspected.stdout, "Fixture volume")) ||
            run(["volume", "rm", volume]).status !== 0) cleanupFailed = true;
        }
      };
      try { cleanup(); } catch { cleanupFailed = true; }
      if (cleanupFailed) {
        failure = new Error((failure ? failure.message + " " : "") + "Fixture cleanup did not complete; discard this runner.");
      }
    }
    if (failure) throw failure;
  }
  await exercise(false);
  await exercise(true);
  return ref;
}

async function main() {
  const args = process.argv.slice(2);
  const repo = process.env.GITHUB_REPOSITORY;
  expect(repo === undefined || isReleaseRepository(repo), "Unexpected repository for the Nodarc registry smoke.");
  expect(args.length === 1, "Usage: node scripts/registry-release-smoke.mjs sha256:<64 lowercase hex digits>");
  imageReference(args[0]); // Invalid input must not reach Docker.
  const docker = dockerExecutable(process.env.PATH);
  const directory = mkdtempSync(join(tmpdir(), "nodarc-registry-smoke-"));
  try {
    const { flags, environment } = dockerSandbox(directory);
    const ref = await runRegistrySmoke(args[0], (argv, options = {}) => spawnSync(docker, [...flags, ...argv], {
      env: options.password ? { ...environment, ADMIN_PASSWORD: options.password } : environment,
      input: options.input,
      encoding: "utf8",
      timeout: options.timeout ?? 20_000,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    }));
    console.log(`Verified anonymous pull, isolated Caddy boot, direct host-loopback boot and owner data persistence in both modes: ${ref}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
