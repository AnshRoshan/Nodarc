// One batch per live composer. Abort is only best effort: a late response
// must neither add a chip nor restart the remainder of an abandoned batch.
export function createChatAttachmentBatch() {
  let current: AbortController | null = null;
  return {
    get busy() { return current !== null; },
    cancel() {
      const batch = current;
      current = null;
      batch?.abort();
      return batch !== null;
    },
    async run<T, U>(items: readonly T[], hooks: {
      eligible: () => boolean;
      progress: (index: number, total: number) => void;
      upload: (item: T, signal: AbortSignal) => Promise<U>;
      ready: (item: T, result: U) => void;
      failed: (item: T, error: unknown) => void;
      finished: () => void;
    }) {
      if (current || !items.length || !hooks.eligible()) return;
      const batch = new AbortController();
      current = batch;
      const live = () => current === batch && hooks.eligible();
      try {
        for (let index = 0; index < items.length; index++) {
          const item = items[index];
          if (!live()) return;
          hooks.progress(index + 1, items.length);
          try {
            const result = await hooks.upload(item, batch.signal);
            if (!live()) return;
            hooks.ready(item, result);
          } catch (error) {
            if (live()) hooks.failed(item, error);
            return;
          }
        }
      } finally {
        if (current === batch) {
          current = null;
          hooks.finished();
        }
      }
    },
  };
}
