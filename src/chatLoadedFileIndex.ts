import { isChatAttachmentLocator } from "./chatAttachmentMarkdown.ts";

export type LoadedChatFile = { message: number; locator: string; name: string; kind: "image" | "voice" | "file" };
export type LoadedChatFileFilter = "all" | "images" | "files";
export const MAX_LOADED_CHAT_NAME_FILTER = 256;

/** Count all loaded attachment occurrences by kind, not unique objects or
 * all files in the conversation. The Files category includes voice notes.
 * Name filtering uses only displayed names, never locators or file content. */
export function filterLoadedChatFiles(files: readonly LoadedChatFile[], filter: LoadedChatFileFilter, nameQuery = "") {
  const images = files.filter(file => file.kind === "image");
  const other = files.filter(file => file.kind !== "image");
  const category = filter === "images" ? images : filter === "files" ? other : files;
  const needle = nameQuery.slice(0, MAX_LOADED_CHAT_NAME_FILTER).trim().normalize("NFC").toLowerCase();
  return {
    counts: { all: files.length, images: images.length, files: other.length },
    matches: needle ? category.filter(file => file.name.normalize("NFC").toLowerCase().includes(needle)) : category,
  };
}


/** Read only markers emitted by the chat renderer. Never visit hrefs, parse
 * arbitrary message text, fetch attachment data, or scan another timeline. */
export function readLoadedChatFiles(timeline: HTMLElement | null): LoadedChatFile[] {
  if (!timeline) return [];
  const files: LoadedChatFile[] = [];
  const rows = Array.from(timeline.querySelectorAll<HTMLElement>("[data-chat-row]")).reverse();
  for (const row of rows) {
    const message = Number(row.dataset.chatRow);
    if (!Number.isSafeInteger(message) || message < 1) continue;
    const seen = new Set<string>();
    for (const node of Array.from(row.querySelectorAll<HTMLElement>("[data-chat-file-locator]"))) {
      const locator = node.dataset.chatFileLocator;
      const kind = node.dataset.chatFileKind;
      if (!isChatAttachmentLocator(locator) || seen.has(locator) ||
          (kind !== "file" && kind !== "voice" && kind !== "image")) continue;
      seen.add(locator);
      const name = (node.dataset.chatFileName ?? node.textContent ?? "").trim() ||
        (kind === "image" ? "Image" : kind === "voice" ? "Voice note" : "File");
      files.push({ message, locator, kind, name });
    }
  }
  return files;
}

/** Re-check that this attachment is still in this rendered message, both at
 * selection and after the search dialog closes. A message may have been edited. */
export function loadedChatFileRow(timeline: HTMLElement | null, file: LoadedChatFile): HTMLElement | null {
  if (!timeline || !Number.isSafeInteger(file.message) || file.message < 1 || !isChatAttachmentLocator(file.locator)) return null;
  const row = timeline.querySelector<HTMLElement>(`[data-chat-row="${file.message}"]`);
  if (!row) return null;
  return Array.from(row.querySelectorAll<HTMLElement>("[data-chat-file-locator]")).some(node =>
    node.dataset.chatFileLocator === file.locator && node.dataset.chatFileKind === file.kind) ? row : null;
}
