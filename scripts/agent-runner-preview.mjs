// Deliberately not an AI agent: a one-shot reference client for the API preview.
// Usage: node scripts/agent-runner-preview.mjs [http://127.0.0.1:3030]
// Enter the single-use pairing token at the hidden terminal prompt (or stdin).
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const DEFAULT_BASE = "http://127.0.0.1:3030";
const TOKEN = /^[0-9a-f]{64}$/i;
const RESPONSE_LIMIT = 64 * 1024;
class PreviewError extends Error {}
export const PREVIEW_REPLY =
  "The reference runner received the explicit room request. This is a deterministic transport check, not an AI-generated answer.";

export function runnerEndpoint(base = DEFAULT_BASE) {
  let url;
  try {
    url = new URL(base);
  } catch {
    throw new PreviewError("Use a Nodarc HTTP loopback or HTTPS origin.");
  }
  if (
    url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))
  ) {
    throw new PreviewError("Use a Nodarc HTTP loopback or HTTPS origin.");
  }
  // Never silently accept an operator's insecure TLS override.
  if (url.protocol === "https:" && process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new PreviewError("HTTPS requires normal certificate verification.");
  }
  return new URL("/api/agent-runner", url);
}

async function post(endpoint, token, payload) {
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(payload),
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status };
    }
    const chunks = [];
    let received = 0;
    for await (const chunk of response.body) {
      received += chunk.byteLength;
      if (received > RESPONSE_LIMIT) throw new Error();
      chunks.push(chunk);
    }
    return { data: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    // No retries on transport or parse errors, and never expose the server's
    // response, request headers, URL or arbitrary exception in the terminal.
    throw new PreviewError(`Runner ${payload.action} outcome is uncertain; stopped. Check the room before revoking or re-enrolling.`);
  }
}

async function checkedPost(endpoint, token, payload) {
  const result = await post(endpoint, token, payload);
  if (result.status !== undefined) {
    throw new PreviewError(`Runner ${payload.action} stopped (HTTP ${result.status}). Check the room; no retry.`);
  }
  if (!result.data || typeof result.data !== "object" || Array.isArray(result.data)) {
    throw new PreviewError(`Runner ${payload.action} returned an invalid response; stopped.`);
  }
  return result.data;
}

function liveExpiry(value) {
  return Number.isSafeInteger(value) && value > Math.floor(Date.now() / 1000);
}

export async function runPreview({
  base, pairingToken, paired = () => {}, pollMs = 1000, waitMs = 120_000,
}) {
  const endpoint = runnerEndpoint(base);
  if (typeof pairingToken !== "string" || !TOKEN.test(pairingToken)) {
    throw new PreviewError("A 64-character pairing token is required.");
  }
  const enrollment = await checkedPost(endpoint, pairingToken, { action: "pair" });
  if (typeof enrollment.runner_token !== "string" || !TOKEN.test(enrollment.runner_token) ||
      enrollment.runner_token === pairingToken || !liveExpiry(enrollment.expires_at)) {
    throw new PreviewError("Pairing returned an invalid enrollment; stopped.");
  }
  const bearer = enrollment.runner_token;
  paired();
  const deadline = performance.now() + waitMs;
  while (performance.now() < deadline && liveExpiry(enrollment.expires_at)) {
    const claimed = await checkedPost(endpoint, bearer, { action: "claim" });
    if (claimed.turn === null) {
      // A confirmed empty claim isn't an ambiguous POST retry. Wait for the
      // next explicit human turn; never retry a failed or lost claim.
      await delay(Math.max(0, Math.min(pollMs, deadline - performance.now())));
      continue;
    }
    const turn = claimed.turn;
    if (!turn || typeof turn.id !== "string" || !TOKEN.test(turn.id) ||
        typeof turn.prompt !== "string" || !turn.prompt.trim() ||
        Buffer.byteLength(turn.prompt) > 4000 || !liveExpiry(turn.expires_at)) {
      throw new PreviewError("Claim returned an invalid or expired turn; stopped.");
    }
    // Ignore the prompt content. No model, shell, files, repository, external
    // service, or second endpoint is invoked, and no prompt is echoed.
    const reply = await checkedPost(endpoint, bearer, {
      action: "reply", turn_id: turn.id, response: PREVIEW_REPLY,
    });
    if (reply.ok !== true) throw new PreviewError("Reply acknowledgement was invalid; stopped.");
    return "replied";
  }
  return "no-turn";
}

async function readToken() {
  const input = process.stdin;
  if (!input.isTTY) {
    const chunks = [];
    let size = 0;
    for await (const chunk of input) {
      size += chunk.length;
      if (size > 128) throw new PreviewError("Invalid pairing token input.");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8").trim();
  }
  process.stderr.write("Paste the one-time pairing token (hidden), then Enter: ");
  return new Promise((resolve, reject) => {
    const bytes = [];
    const finish = (error) => {
      input.removeListener("data", onData);
      input.removeListener("error", onError);
      input.removeListener("end", onError);
      input.setRawMode(false);
      input.pause();
      process.stderr.write("\n");
      if (error) reject(new PreviewError("Pairing token input cancelled or invalid."));
      else resolve(Buffer.from(bytes).toString("utf8"));
    };
    const onError = () => finish(true);
    const onData = (chunk) => {
      for (const byte of chunk) {
        if (byte === 13 || byte === 10) return finish(false);
        if (byte === 3 || byte === 4 || byte === 27) return finish(true);
        if (byte === 8 || byte === 127) bytes.pop();
        else {
          const hex = (byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 70) || (byte >= 97 && byte <= 102);
          if (bytes.length >= 64 || !hex) return finish(true);
          bytes.push(byte);
        }
      }
    };
    input.setRawMode(true);
    input.on("data", onData);
    input.once("error", onError);
    input.once("end", onError);
    input.resume();
  });
}

async function main() {
  if (process.argv.length > 3) throw new PreviewError("Usage: node scripts/agent-runner-preview.mjs [CORTEX_ORIGIN]");
  const base = process.argv[2] ?? DEFAULT_BASE;
  runnerEndpoint(base); // reject invalid destinations before reading the token
  const pairingToken = await readToken();
  const result = await runPreview({ base, pairingToken, paired: () => {
    console.log("Paired. Request a reply in your room now; waiting up to two minutes.");
  } });
  if (result === "replied") console.log("One demonstration reply accepted. The runner has stopped.");
  else console.log("No request received within this run. The runner has stopped.");
  console.log("Revoke the enrollment in the room to pair another runner.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Only our fixed messages are useful. Do not serialize arbitrary exceptions.
    const safe = error instanceof PreviewError;
    console.error(safe ? error.message : "Preview stopped. Check the room; no retry.");
    process.exitCode = 1;
  });
}
