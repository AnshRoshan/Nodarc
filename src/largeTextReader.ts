// Bound what the browser retains and renders, even when the server sends the
// complete file or the size in the file list is stale.
export const PREVIEW_BYTES = 256 * 1024;

export async function readTextPrefix(response: Response) {
  if (!response.ok || !response.body ||
      response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "text/plain") {
    // Do not render a login page or an error body as though it were file data.
    void response.body?.cancel().catch(() => {});
    throw new Error("Preview unavailable");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let remaining = PREVIEW_BYTES;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text: text + decoder.decode(), truncated: false };
      const take = Math.min(remaining, value.length);
      text += decoder.decode(value.subarray(0, take), { stream: true });
      remaining -= take;
      if (take !== value.length) {
        // No final decoder flush: the preview may end inside a UTF-8 character.
        void reader.cancel().catch(() => {});
        return { text, truncated: true };
      }
    }
  } finally {
    reader.releaseLock();
  }
}
