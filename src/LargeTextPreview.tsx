import { Box, Button, Flex, Text, useToast } from "@chakra-ui/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { downloadFile, FileDownloadUnavailable, type FileRow, rawUrl } from "./api";
import { PREVIEW_BYTES, readTextPrefix } from "./largeTextReader";

type View =
  | { kind: "loading" }
  | { kind: "denied" }
  | { kind: "error" }
  | { kind: "ready"; text: string; truncated: boolean };

// Keyed by file + document identity in EditorPane. A tab change unmounts the
// old read and clears its content rather than displaying it under a new path.
export default function LargeTextPreview({
  file, canDownload,
}: { file: FileRow; canDownload: boolean }) {
  const [view, setView] = useState<View>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const downloadVisit = useRef<AbortController | null>(null);
  const toast = useToast();
  const url = rawUrl(file);
  useEffect(() => {
    const abort = new AbortController();
    void (async () => {
      try {
        const response = await fetch(url, {
          credentials: "same-origin", cache: "no-store", redirect: "error",
          signal: abort.signal,
        });
        if ([401, 403, 404].includes(response.status)) {
          void response.body?.cancel().catch(() => {});
          if (!abort.signal.aborted) setView({ kind: "denied" });
          return;
        }
        const result = await readTextPrefix(response);
        if (!abort.signal.aborted) setView({ kind: "ready", ...result });
      } catch {
        if (!abort.signal.aborted) setView({ kind: "error" });
      }
    })();
    return () => abort.abort();
  }, [url, attempt]);

  // Cancellation occurs as the old view unmounts (or loses its download
  // permission), before a late response can start a browser download.
  useLayoutEffect(() => {
    setDownloading(false);
    return () => {
      downloadVisit.current?.abort();
      downloadVisit.current = null;
    };
  }, [url, canDownload]);

  function beginDownload() {
    if (!canDownload || downloadVisit.current) return;
    const abort = new AbortController();
    downloadVisit.current = abort;
    setDownloading(true);
    void downloadFile(file, abort.signal)
      .catch((error) => {
        if (abort.signal.aborted || downloadVisit.current !== abort) return;
        if (error instanceof FileDownloadUnavailable) {
          setView({ kind: "denied" });
        } else {
          toast({ title: "Download failed", status: "error" });
        }
      })
      .finally(() => {
        if (downloadVisit.current !== abort) return;
        downloadVisit.current = null;
        setDownloading(false);
      });
  }

  return (
    <Flex direction="column" flex={1} minH={0} minW={0} p={3} gap={2}>
      <Flex align="center" gap={3} flexWrap="wrap">
        <Text fontSize="sm">Large text file · Read-only preview</Text>
        {view.kind === "ready" && canDownload && (
          <Button size="xs" isLoading={downloading} onClick={beginDownload}>
            Download full file
          </Button>
        )}
      </Flex>
      {view.kind === "loading" && <Text role="status">Loading preview…</Text>}
      {(view.kind === "denied" || view.kind === "error") && (
        <Box>
          <Text role="alert">{view.kind === "denied"
            ? "This file is unavailable or you no longer have access."
            : "The preview could not be loaded."}</Text>
          <Button size="xs" mt={2} onClick={() => {
            setView({ kind: "loading" });
            setAttempt((n) => n + 1);
          }}>Retry preview</Button>
        </Box>
      )}
      {view.kind === "ready" && <>
        {view.truncated && <Text fontSize="xs" color="ink.muted">
          Showing the first {PREVIEW_BYTES / 1024} KiB.
        </Text>}
        <Box as="textarea" aria-label={`Read-only preview of ${file.path}`}
          readOnly value={view.text} spellCheck={false} wrap="off"
          flex={1} minH={0} minW={0} p={2} resize="none"
          bg="surface.bg" fontFamily="mono" fontSize="sm" />
      </>}
    </Flex>
  );
}
