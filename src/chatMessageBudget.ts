// The server admits at most 8,000 UTF-8 bytes after trimming. Attachments
// contribute their Markdown references, not the uploaded file's byte size.
export const MAX_CHAT_MESSAGE_BYTES = 8_000;
const encoder = new TextEncoder();

// Rust str::trim uses Unicode White_Space, which differs from JS trim()
// (e.g. U+0085 is whitespace and U+FEFF is not).
function trimChatText(raw: string): string {
  return raw.replace(/^[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g, "");
}

export type MessageBudget =
  | { status: "invalid"; text: string; bytes: null }
  | { status: "empty" | "too-large" | "ready"; text: string; bytes: number };

export function assessChatBody(raw: string): MessageBudget {
  const text = trimChatText(raw);
  // TextEncoder would silently replace an unpaired surrogate. The server's
  // JSON parser cannot admit that original text; don't claim a precise
  // UTF-8 count or change the user's draft to a replacement character.
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return { status: "invalid", text, bytes: null };
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return { status: "invalid", text, bytes: null };
    }
  }
  const bytes = encoder.encode(text).length;
  return { status: !bytes ? "empty" : bytes > MAX_CHAT_MESSAGE_BYTES ? "too-large" : "ready", text, bytes };
}

/** Same body used for the displayed budget and the deliberate write. No
 * truncation, replacement, attachment upload or draft-store side effect. */
export function composeChatBody(draft: string, attachments: readonly string[]): MessageBudget {
  return assessChatBody([trimChatText(draft), attachments.join("\n")].filter(Boolean).join("\n"));
}
