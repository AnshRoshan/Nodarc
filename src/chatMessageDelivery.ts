// A missing acknowledgment is not evidence that the server rejected a post.
// One guard belongs to one mounted conversation. It holds no message content.
export type MessageDeliveryPhase = "ready" | "posting" | "unconfirmed" | "checking";

export function requireMessageAcknowledgment(value: unknown): void {
  if (!value || typeof value !== "object" || !("ok" in value) || value.ok !== true)
    throw new Error("Message delivery was not confirmed.");
}

// Unlike a plain message POST, a successful poll creation returns its new row ID.
export function requirePollAcknowledgment(value: unknown): { message_id: number } {
  const id = value && typeof value === "object" && "message_id" in value ? value.message_id : null;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)
    throw new Error("Poll creation was not confirmed.");
  return { message_id: id };
}

async function acceptDeleteResponse(response: Response, refusal: string): Promise<void> {
  if (!response.ok) throw Object.assign(new Error(refusal), { status: response.status });
  requireMessageAcknowledgment(await response.json());
}

// Preserve HTTP status without trusting arbitrary JSON bodies as success.
export function acceptConversationClearResponse(response: Response): Promise<void> {
  return acceptDeleteResponse(response, "The conversation clear was refused.");
}

// A single-message DELETE can report a refusal for an already missing row.
export function acceptMessageDeleteResponse(response: Response): Promise<void> {
  return acceptDeleteResponse(response, "The message deletion was refused.");
}

/** Leave previously loaded history intact if review fails. Only discard old
 * snapshots after the caller accepts a fresh current conversation read. */
export async function discardHistoryAfterFreshRead(
  read: () => Promise<boolean>, isCurrent: () => boolean, discard: () => void,
): Promise<boolean> {
  if (!await read() || !isCurrent()) return false;
  discard();
  return true;
}

export function createMessageDeliveryGuard(
  knownRejections = [400, 401, 403, 404, 413],
) {
  let phase: MessageDeliveryPhase = "ready";
  return {
    get phase(): MessageDeliveryPhase { return phase; },
    async post(write: () => Promise<void>): Promise<"sent" | "unconfirmed" | "blocked"> {
      if (phase !== "ready") return "blocked";
      phase = "posting";
      try {
        await write();
        phase = "ready";
        return "sent";
      } catch (error) {
        const code = error && typeof error === "object" && "status" in error ? error.status : null;
        // These endpoints reject invalid inputs, denied access and oversized
        // payloads before writing. Do not expose unknown errors as rejections.
        if (typeof code === "number" && knownRejections.includes(code)) {
          phase = "ready";
          throw error;
        }
        phase = "unconfirmed";
        return "unconfirmed";
      }
    },
    async refresh(read: () => Promise<boolean>): Promise<boolean> {
      if (phase !== "unconfirmed") return false;
      phase = "checking";
      let fresh = false;
      try { fresh = await read(); } catch { /* Stay locked until a successful read. */ }
      phase = fresh ? "ready" : "unconfirmed";
      return fresh;
    },
  };
}

// Whole-thread DELETE is not safely replayable: new messages can arrive
// after the first confirmation. Every attempt requires its own confirmation,
// and an unknown acknowledgement requires a successful read before another.
export function createConversationClearGuard() {
  // A forbidden or missing DELETE target is not proof that the user can no
  // longer read this conversation. Require a scoped GET before unlocking.
  const delivery = createMessageDeliveryGuard([400, 401, 413]);
  let confirming = false;
  return {
    get phase(): MessageDeliveryPhase { return delivery.phase; },
    requestConfirmation(): boolean {
      if (confirming || delivery.phase !== "ready") return false;
      confirming = true;
      return true;
    },
    cancelConfirmation(): void { confirming = false; },
    confirm(write: () => Promise<void>) {
      if (!confirming || delivery.phase !== "ready") return null;
      confirming = false;
      let refused = false;
      return delivery.post(async () => {
        try {
          await write();
        } catch (error) {
          const status = error && typeof error === "object" && "status" in error ? error.status : null;
          refused = status === 403 || status === 404;
          throw error;
        }
      }).then(result => result === "unconfirmed" && refused ? "refused" as const : result);
    },
    refresh(read: () => Promise<boolean>): Promise<boolean> {
      return delivery.refresh(read);
    },
  };
}
