import { encFetch } from "./crypto";
import { MAX_VIEWED_BATCH, positiveViewedId, receiptCount, receiptPreference, type ChatViewedCount, type ChatViewedPreference } from "./chatViewedReceipts";

const marker = { "X-Cortex-Viewed-Action": "1" };
const preferencePath = "/api/chat/viewed-preference";
const receiptPath = "/api/chat/viewed";

export async function getViewedPreference(signal: AbortSignal): Promise<ChatViewedPreference> {
  const result = receiptPreference(await encFetch<unknown>(preferencePath, { method:"GET", signal }));
  if (!result) throw new Error("View receipt preference not confirmed");
  return result;
}

export async function setViewedPreference(enabled: boolean, signal: AbortSignal): Promise<ChatViewedPreference> {
  if (typeof enabled !== "boolean") throw new Error("Invalid view receipt preference");
  const result = receiptPreference(await encFetch<unknown>(preferencePath,
    { method:"PUT", headers:marker, body:{enabled}, signal }));
  if (!result || !result.available || result.enabled !== enabled) throw new Error("View receipt preference not confirmed");
  return result;
}

export async function reportViewed(groupId: number, messageIds: number[], signal: AbortSignal): Promise<void> {
  if (!positiveViewedId(groupId) || !messageIds.length || messageIds.length > MAX_VIEWED_BATCH ||
      !messageIds.every(positiveViewedId) || new Set(messageIds).size !== messageIds.length)
    throw new Error("Invalid view receipt batch");
  const ack = await encFetch<unknown>(receiptPath, { method:"POST", headers:marker,
    body:{group_id:groupId,message_ids:messageIds}, signal });
  if (!ack || typeof ack !== "object" || !("ok" in ack) || ack.ok !== true)
    throw new Error("View receipts not confirmed");
}

export async function getViewedCount(groupId: number, messageId: number, signal: AbortSignal): Promise<ChatViewedCount> {
  if (!positiveViewedId(groupId) || !positiveViewedId(messageId)) throw new Error("Invalid view count");
  const query = new URLSearchParams({group_id:String(groupId),message_id:String(messageId)});
  const result = receiptCount(await encFetch<unknown>(receiptPath + "?" + query, { method:"GET", signal }), messageId);
  if (!result) throw new Error("View count unavailable");
  return result;
}
