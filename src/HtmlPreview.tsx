import { Box, Flex, Text } from "@chakra-ui/react";
import { useLayoutEffect, useMemo, useState } from "react";

import * as api from "./api";
import type { FileRow } from "./api";
import { inlineCssText, localStylesheetHref, requestedStylesheets } from "./htmlPreviewAssets";
import { PREVIEW_BYTES, readTextPrefix } from "./largeTextReader";
import { workspaceLinkTarget } from "./workspaceLinkTarget";

function stylesheetLinks(doc: Document): HTMLLinkElement[] {
  return Array.from(doc.querySelectorAll<HTMLLinkElement>("link[rel][href]"))
    .filter(link => (link.getAttribute("rel") || "").toLowerCase().split(/\s+/).includes("stylesheet"));
}

function prepareHtml(text: string) {
  const doc = new DOMParser().parseFromString(text, "text/html");
  for (const script of Array.from(doc.querySelectorAll("script"))) script.remove();
  const localRefs = stylesheetLinks(doc)
    .map(link => localStylesheetHref(link.getAttribute("href")))
    .filter((href): href is string => href !== null);
  return { doc, localRefs, requested: requestedStylesheets(localRefs) };
}

// Keep external/nonlocal links and the iframe's existing sandbox policy.
// A local stylesheet is either admitted and inlined or absent, never left
// to issue an arbitrary URL request from the srcDoc frame.
function inlineAssets(doc: Document, assets: Map<string, string>) {
  const copy = doc.cloneNode(true) as Document;
  for (const link of stylesheetLinks(copy)) {
    const href = localStylesheetHref(link.getAttribute("href"));
    if (href === null) continue;
    const css = assets.get(href);
    if (css === undefined) {
      link.remove();
      continue;
    }
    const style = copy.createElement("style");
    style.textContent = "\n" + inlineCssText(css) + "\n";
    link.replaceWith(style);
  }
  return copy.documentElement.outerHTML;
}

type StylesheetVisit = { source: FileRow; hrefs: string[] };
type Snapshot = { visit: StylesheetVisit; assets: Map<string, string> };
const NO_STYLES = new Map<string, string>();

async function readStylesheets(visit: StylesheetVisit, signal: AbortSignal) {
  const source = visit.source;
  const workspace = await api.getWorkspace(source.workspace_id, signal);
  const assets = new Map<string, string>();
  // The source must still be identified in this admitted workspace before
  // any additional raw-file request is made.
  if (signal.aborted || !workspace.files.some(file =>
    file.id === source.id && file.doc_id === source.doc_id && file.path === source.path
  )) return assets;

  const requests = new Map<number, Promise<string | undefined>>();
  const targets = new Map<string, number>();
  let denied = false;
  for (const href of visit.hrefs) {
    if (signal.aborted) return NO_STYLES;
    const target = workspaceLinkTarget(href, source, workspace.files)?.file;
    if (!target || target.id === source.id || target.kind !== "text" ||
        !/\.css$/i.test(target.path) || target.size > PREVIEW_BYTES) continue;
    targets.set(href, target.id);
    if (!requests.has(target.id)) {
      requests.set(target.id, (async () => {
        try {
          const response = await fetch(api.rawUrl(target), {
            credentials: "same-origin", cache: "no-store", redirect: "error", signal,
          });
          if (signal.aborted) {
            void response.body?.cancel().catch(() => {});
            return undefined;
          }
          if ([401, 403, 404].includes(response.status)) denied = true;
          const { text, truncated } = await readTextPrefix(response);
          return truncated || signal.aborted ? undefined : text;
        } catch {
          return undefined;
        }
      })());
    }
  }
  await Promise.all(Array.from(requests.values()));
  // An access loss may concern the entire visit, not just one file.
  if (denied || signal.aborted) return NO_STYLES;
  for (const [href, id] of Array.from(targets)) {
    const css = await requests.get(id);
    if (css !== undefined) assets.set(href, css);
  }
  return signal.aborted ? NO_STYLES : assets;
}

// Renders uploaded HTML as a static document in a fully sandboxed iframe.
function HtmlPreview({ text, file }: { text: string; file?: FileRow }) {
  const prepared = useMemo(() => file ? prepareHtml(text) : null, [text, !!file]);
  const sourceKey = file ? JSON.stringify([file.workspace_id, file.id, file.doc_id, file.path]) : null;
  const refsKey = JSON.stringify(prepared?.requested ?? []);
  // Object identity represents a fresh visit, including A -> B -> A. Never
  // reuse an old result just because a later source has the same locator.
  const visit = useMemo<StylesheetVisit | null>(() =>
    file && prepared?.requested.length ? { source: { ...file }, hrefs: prepared.requested } : null,
    [sourceKey, refsKey],
  );
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  useLayoutEffect(() => {
    setSnapshot(null);
    if (!visit) return;
    const abort = new AbortController();
    void readStylesheets(visit, abort.signal)
      .then(assets => {
        if (!abort.signal.aborted) setSnapshot({ visit, assets });
      })
      .catch(() => {
        if (!abort.signal.aborted) setSnapshot({ visit, assets: NO_STYLES });
      });
    return () => abort.abort();
  }, [visit]);

  const admitted = snapshot?.visit === visit ? snapshot?.assets : undefined;
  const assets = admitted ?? NO_STYLES;
  const doc = useMemo(
    () => prepared ? inlineAssets(prepared.doc, assets) : text,
    [prepared, assets, text],
  );
  const loading = !!visit && !admitted;
  const missing = prepared?.localRefs.some(href => !assets.has(href));
  return (
    <Flex flex={1} minH={0} direction="column" bg="white">
      {(loading || missing) && (
        <Text role="status" px={3} py={1} fontSize="xs" bg="surface.panel" color="ink.muted">
          {loading ? "Loading local styles…" : "Some local styles are unavailable."}
        </Text>
      )}
      <Box flex={1} minH={0}>
        <iframe
          title="HTML preview"
          srcDoc={doc}
          sandbox=""
          style={{
            width: "100%",
            height: "100%",
            border: "none",
            background: "white",
          }}
        />
      </Box>
    </Flex>
  );
}

export default HtmlPreview;
