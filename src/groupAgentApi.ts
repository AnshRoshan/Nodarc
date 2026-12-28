import { encFetch } from "./crypto";

export const MAX_AGENT_PROMPT_BYTES = 4000;
export const promptBytes = (prompt: string) =>
  new TextEncoder().encode(prompt).length;

type TurnState = "queued" | "claimed" | "completed" | "cancelled";
export type AgentTurn = {
  id: string;
  requester_id: number;
  state: TurnState;
  prompt: string;
  response: string | null;
  expires_at: number;
};
export type AgentStatus = {
  kind: "external_agent";
  state: "not_enrolled" | "awaiting_pairing" | "paired";
  expires_at?: number;
  turn: AgentTurn | null;
};
type EnrollResult = { pairing_token: string; expires_at: number };
type AskResult = { turn_id: string; state: "queued"; expires_at: number };
type OkResult = { ok: true };
export type AgentAction =
  | { action: "enroll" }
  | { action: "revoke" }
  | { action: "ask"; prompt: string }
  | { action: "cancel"; turn_id: string };

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function expiry(value: unknown): value is number {
  // Unix seconds; an invalid value must not keep a pairing secret on screen.
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validTurn(turn: unknown): turn is AgentTurn {
  return (
    object(turn) &&
    typeof turn.id === "string" &&
    typeof turn.requester_id === "number" &&
    Number.isSafeInteger(turn.requester_id) &&
    (turn.state === "queued" ||
      turn.state === "claimed" ||
      turn.state === "completed" ||
      turn.state === "cancelled") &&
    typeof turn.prompt === "string" &&
    (turn.response === null || typeof turn.response === "string") &&
    expiry(turn.expires_at)
  );
}

export async function getGroupAgent(
  groupId: number,
  signal: AbortSignal,
): Promise<AgentStatus> {
  const result = await encFetch<unknown>(`/api/group-agents/${groupId}`, {
    method: "GET",
    signal,
  });
  if (
    !object(result) ||
    result.kind !== "external_agent" ||
    (result.state !== "not_enrolled" &&
      result.state !== "awaiting_pairing" &&
      result.state !== "paired") ||
    (result.expires_at != null && !expiry(result.expires_at)) ||
    (result.turn !== null && !validTurn(result.turn))
  ) {
    throw new Error("Invalid agent status");
  }
  return result as AgentStatus;
}

export async function groupAgentAction(
  groupId: number,
  action: AgentAction,
  signal: AbortSignal,
): Promise<EnrollResult | AskResult | OkResult> {
  const result = await encFetch<unknown>(`/api/group-agents/${groupId}`, {
    method: "POST",
    headers: { "X-Cortex-Agent-Action": "1" },
    body: action,
    signal,
  });
  if (!object(result)) throw new Error("Invalid agent action result");
  if (
    action.action === "enroll" &&
    typeof result.pairing_token === "string" &&
    result.pairing_token.length > 0 &&
    expiry(result.expires_at)
  ) {
    return {
      pairing_token: result.pairing_token,
      expires_at: result.expires_at,
    };
  }
  if (
    action.action === "ask" &&
    typeof result.turn_id === "string" &&
    result.state === "queued" &&
    expiry(result.expires_at)
  ) {
    return {
      turn_id: result.turn_id,
      state: result.state,
      expires_at: result.expires_at,
    };
  }
  if (
    (action.action === "revoke" || action.action === "cancel") &&
    result.ok === true
  ) {
    return { ok: true };
  }
  throw new Error("Invalid agent action result");
}
