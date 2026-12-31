import { isChatAttachmentLocator, singleChatAttachment } from "./chatAttachmentMarkdown.ts";

export const MAX_PREVIEW_SIDE = 2048;
export const MAX_PREVIEW_PIXELS = 4_000_000;

export type ChatImageReference = { message: number; locator: string; name: string; kind: "image" };

/** Only a still-admitted single-image row can be previewed. No search,
 * inferred links, or arbitrary supplied URLs. */
export function currentSingleImage(
  rows: readonly { id: number; body: string }[], message: number, locator: string,
): ChatImageReference | null {
  if (!Number.isSafeInteger(message) || message < 1 || !isChatAttachmentLocator(locator)) return null;
  const matches = rows.filter(row => row.id === message);
  if (matches.length !== 1) return null;
  const image = singleChatAttachment(matches[0].body);
  return image?.kind === "image" && image.url === locator
    ? { message, locator, name: image.name, kind: "image" } : null;
}

export function previewDimensions(width: number, height: number): { width: number; height: number } | null {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return null;
  const scale = Math.min(1, MAX_PREVIEW_SIDE / width, MAX_PREVIEW_SIDE / height,
    Math.sqrt(MAX_PREVIEW_PIXELS / (width * height)));
  const w = Math.max(1, Math.floor(width * scale)), h = Math.max(1, Math.floor(height * scale));
  return w <= MAX_PREVIEW_SIDE && h <= MAX_PREVIEW_SIDE && w * h <= MAX_PREVIEW_PIXELS
    ? { width: w, height: h } : null;
}

/** A decoded exact same-origin resource already rendered in chat, never a
 * new image element, URL assignment, fetch, download, or speculative load. */
export function loadedPreviewImage(image: HTMLImageElement, locator: string, origin: string): boolean {
  if (!isChatAttachmentLocator(locator) || image.getAttribute("src") !== locator ||
      !image.complete || !previewDimensions(image.naturalWidth, image.naturalHeight)) return false;
  try { return image.currentSrc === new URL(locator, origin).href; }
  catch { return false; }
}

/** Draw one bounded frame into the provided view-only canvas. Do not read
 * pixels back, serialize, export, cache or retain a full-size scratch copy. */
export function drawLoadedPreview(
  canvas: HTMLCanvasElement, image: HTMLImageElement, locator: string, origin: string,
): (() => void) | null {
  const clear = () => { canvas.width = 0; canvas.height = 0; };
  clear();
  if (!loadedPreviewImage(image, locator, origin)) return null;
  const size = previewDimensions(image.naturalWidth, image.naturalHeight);
  if (!size) return null;
  try {
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext("2d");
    if (!context) { clear(); return null; }
    context.drawImage(image, 0, 0, size.width, size.height);
    return clear;
  } catch { clear(); return null; }
}
