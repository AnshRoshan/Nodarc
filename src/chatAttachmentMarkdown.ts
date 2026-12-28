// Canonical upload locators are relative same-origin routes. An optional
// simple name query carries the existing voice-note extension hint.
export const CHAT_AUDIO_RE = /\.(webm|ogg|oga|mp3|m4a|wav|aac|flac|opus)$/i;
export function isChatAttachmentLocator(url: unknown): url is string {
  return typeof url === "string" && url === url.trim() &&
    /^\/api\/chat-image\/[1-9]\d*(?:\?name=[A-Za-z0-9._~-]+)?$/.test(url);
}

// Treat file labels as text, never Markdown structure. Preserve ordinary
// filenames and Unicode; render line-breaking/control characters as spaces.
export function formatChatAttachment(label: string, url: string, image = false): string {
  if (!isChatAttachmentLocator(url)) throw new Error("Invalid chat attachment locator");
  const escaped = label.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/[\\\[\]*_`&<>~!|]/g, "\\$&");
  return `${image ? "!" : ""}[${escaped}](${url})`;
}

export type SingleChatAttachment = { kind: "image" | "voice" | "file"; url: string; name: string };
function asciiPunctuation(value: string | undefined) {
  if (!value) return false;
  const code = value.charCodeAt(0);
  return (code >= 33 && code <= 47) || (code >= 58 && code <= 64) ||
    (code >= 91 && code <= 96) || (code >= 123 && code <= 126);
}

/** Only a body consisting of one canonical attachment is rendered as a
 * special card. Ordinary Markdown links go through the native link renderer.
 * Unescape label punctuation so a generated filename displays literally. */
export function singleChatAttachment(body: string): SingleChatAttachment | null {
  const text = body.trim();
  const image = text.startsWith("![");
  if (!image && !text.startsWith("[")) return null;
  let name = "";
  let i = image ? 2 : 1;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && asciiPunctuation(text[i+1])) {
      name += text[++i];
    } else if (c === "]") break;
    else if (c === "[" || c === "\r" || c === "\n") return null;
    else name += c;
  }
  if (text.slice(i, i+2) !== "](" || !text.endsWith(")")) return null;
  const url = text.slice(i+2, -1);
  if (!isChatAttachmentLocator(url)) return null;
  if (image || /\.(png|jpe?g|gif|webp|svg|bmp|avif)(\?|$)/i.test(url))
    return { kind: "image", url, name: name || "Image" };
  if (CHAT_AUDIO_RE.test(url)) return { kind: "voice", url, name: name || "Voice note" };
  return { kind: "file", url, name: name || "File" };
}
