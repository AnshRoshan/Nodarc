import {
  Box, Button, FormControl, FormLabel, Input, Modal, ModalBody, ModalCloseButton,
  ModalContent, ModalFooter, ModalHeader, ModalOverlay, Stack, Text,
} from "@chakra-ui/react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

import type { FileRow } from "./api";
import { createFileLinkResolver, freshFileLinkDestination, freshFileLinkFragment } from "./fileLinkClient";
import {
  incomingFileLink, localFileLinkInput, type FileLinkContext, type FileLinkScope,
  type FileLocation, type LocatedWorkspace, type FileLinkResult,
} from "./fileLinkResolver";

type Intent =
  | { id: number; kind: "open"; input: string }
  | { id: number; kind: "copy"; file: FileRow };

/** Capture a link as a local dialog input before any workspace-slug rewrite.
 * Link arrival is never permission to resolve, switch organization or open. */
export function useFileLinkIntent(enabled = true, initialFragment?: string) {
  const ordinal = useRef(initialFragment ? 1 : 0);
  const [intent, setIntent] = useState<Intent | null>(() => initialFragment
    ? { id: 1, kind: "open", input: initialFragment } : null);
  const showOpen = useCallback((input = "") => {
    setIntent({ id: ++ordinal.current, kind: "open", input });
  }, []);
  const showCopy = useCallback((file: FileRow) => {
    setIntent({ id: ++ordinal.current, kind: "copy", file });
  }, []);
  const close = useCallback(() => setIntent(null), []);
  useLayoutEffect(() => {
    if (!enabled) return;
    const capture = () => {
      const fragment = incomingFileLink(window.location);
      if (!fragment) return;
      // A stable ID is not a secret; removing this hash prevents repeated
      // prompts and protects the link from normal slug history rewrites.
      try { window.history.replaceState(window.history.state, "", "/"); }
      catch { /* no request or navigation was authorized */ }
      showOpen(fragment);
    };
    capture();
    window.addEventListener("hashchange", capture);
    window.addEventListener("popstate", capture);
    return () => {
      window.removeEventListener("hashchange", capture);
      window.removeEventListener("popstate", capture);
    };
  }, [enabled, showOpen]);
  return { intent, showOpen, showCopy, close };
}

type Props = {
  context: FileLinkContext;
  isCurrent: () => boolean;
  intent: Intent;
  onClose: () => void;
  onNavigate: (location: FileLocation, verified: LocatedWorkspace, current: () => boolean) => boolean;
};

const unavailable = "This file link is unavailable. Check its address and your current access.";

/** Every capability is local to this modal incarnation. Cancel or scope loss
 * aborts current reads, clears proposals and prevents a stale response from
 * making anything visible or changing the current workspace. */
export default function StableResourceLinks({ context, isCurrent, intent, onClose, onNavigate }: Props) {
  const capturedContext = useRef(context);
  const lifetime = useRef<AbortController | null>(null);
  const resolver = useRef<ReturnType<typeof createFileLinkResolver> | null>(null);
  const busy = useRef(false);
  const [waiting, setWaiting] = useState(false);
  const [input, setInput] = useState(intent.kind === "open" ? intent.input : "");
  const [proposal, setProposal] = useState<Extract<FileLinkResult, { location: FileLocation }> | null>(null);
  const [link, setLink] = useState("");
  const [message, setMessage] = useState("");
  const [copied, setCopied] = useState(false);
  const linkInput = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    const closePage = () => { abort.abort(); resolver.current?.dispose(); onClose(); };
    window.addEventListener("pagehide", closePage);
    return () => {
      window.removeEventListener("pagehide", closePage);
      abort.abort();
      resolver.current?.dispose();
      resolver.current = null;
      lifetime.current = null;
      busy.current = false;
    };
  }, [onClose]);

  // The parent memoizes the context object for each exact live viewer/org/
  // workspace visit. Do not carry a dialog's text or proposal across visits.
  useLayoutEffect(() => {
    if (capturedContext.current !== context || !isCurrent()) {
      lifetime.current?.abort();
      resolver.current?.dispose();
      onClose();
    }
  }, [context, isCurrent, onClose]);

  function scope(): FileLinkScope | null {
    const abort = lifetime.current;
    const current = () => lifetime.current === abort && !abort?.signal.aborted &&
      capturedContext.current === context && isCurrent();
    return abort && current() ? { ...context, signal: abort.signal, isCurrent: current } : null;
  }

  function close() {
    lifetime.current?.abort();
    resolver.current?.dispose();
    onClose();
  }

  function start() { busy.current = true; setWaiting(true); setMessage(""); setCopied(false); }
  function finish(s: FileLinkScope) {
    if (s.isCurrent()) { busy.current = false; setWaiting(false); }
    else if (lifetime.current?.signal === s.signal) close();
  }

  async function resolve() {
    const s = scope();
    if (!s || busy.current) return;
    setProposal(null);
    const fragment = localFileLinkInput(input, window.location.origin);
    if (!fragment) { setMessage(unavailable); return; }
    start();
    resolver.current?.dispose();
    const currentResolver = createFileLinkResolver(s);
    resolver.current = currentResolver;
    try {
      const result = await currentResolver.resolve(fragment);
      if (!s.isCurrent() || resolver.current !== currentResolver) return;
      if (result.location && result.isCurrent()) setProposal(result);
      else setMessage(unavailable);
    } finally { finish(s); }
  }

  async function open() {
    const s = scope();
    if (!s || busy.current || !proposal?.isCurrent()) return;
    const current = () => s.isCurrent() && proposal.isCurrent();
    start();
    try {
      const verified = await freshFileLinkDestination({ ...s, isCurrent: current }, proposal.location);
      if (!current()) return;
      if (verified && onNavigate(proposal.location, verified, current)) {
        close();
        return;
      }
      setProposal(null);
      setMessage(unavailable);
    } finally { finish(s); }
  }

  async function prepare(copy: boolean) {
    const s = scope();
    if (intent.kind !== "copy" || !s || busy.current) return;
    start();
    // Freshly check the selected file before revealing the link and before
    // every clipboard attempt. A missing/recreated file clears the old link.
    try {
      const fragment = await freshFileLinkFragment(s, intent.file);
      if (!s.isCurrent()) return;
      if (!fragment) { setLink(""); setMessage(unavailable); return; }
      const value = window.location.origin + "/" + fragment;
      setLink(value);
      if (copy) {
        try {
          if (!navigator.clipboard?.writeText) throw new Error();
          if (!s.isCurrent()) return;
          await navigator.clipboard.writeText(value);
          if (s.isCurrent()) setCopied(true);
        } catch {
          if (s.isCurrent()) {
            setMessage("Clipboard unavailable. Select and copy the link manually.");
            linkInput.current?.select();
          }
        }
      }
    } finally { finish(s); }
  }

  const switching = !!proposal && context.role === "root" && context.orgId !== proposal.location.org_id;
  return (
    <Modal isOpen onClose={close} isCentered size="md">
      <ModalOverlay bg="blackAlpha.600" />
      <ModalContent mx={3} bg="surface.panel" borderColor="surface.border" border="1px solid">
        <ModalHeader fontSize="md">{intent.kind === "copy" ? "Copy private file link" : "Open private file link"}</ModalHeader>
        <ModalCloseButton />
        <ModalBody>
          <Stack spacing={4}>
            <Text fontSize="sm" color="ink.muted">
              Links refer to the same file or board even after a rename. They never grant access.
            </Text>
            {intent.kind === "open" ? (
              <>
                <FormControl>
                  <FormLabel fontSize="sm">Workspace file link</FormLabel>
                  <Input
                    value={input} onChange={e => {
                      resolver.current?.cancel();
                      setProposal(null);
                      setMessage("");
                      setInput(e.target.value);
                    }}
                    placeholder="Paste a link from this workspace"
                    isDisabled={waiting}
                    autoComplete="off"
                  />
                </FormControl>
                {proposal && (
                  <Box role="status" bg="surface.sunken" p={3} borderRadius="md">
                    <Text fontSize="sm">
                      {switching
                        ? "This link refers to another organization. Switch there explicitly, then review the link again before opening."
                        : "This file is available. Open its current workspace and verify the file again."}
                    </Text>
                  </Box>
                )}
              </>
            ) : (
              <>
                <Text fontSize="sm" overflowWrap="anywhere">{intent.file.path}</Text>
                {link && (
                  <FormControl>
                    <FormLabel fontSize="sm">Private link</FormLabel>
                    <Input ref={linkInput} value={link} isReadOnly onFocus={e => e.currentTarget.select()} />
                  </FormControl>
                )}
                <Text fontSize="xs" color="ink.muted">
                  Only people who are already authorized can open it. Nothing is sent automatically.
                </Text>
              </>
            )}
            {message && <Text role="alert" fontSize="sm" color="ink.muted">{message}</Text>}
            {copied && <Text role="status" fontSize="sm">Link copied.</Text>}
          </Stack>
        </ModalBody>
        <ModalFooter gap={2} flexWrap="wrap">
          <Button variant="ghost" onClick={close}>Close</Button>
          {intent.kind === "copy" ? (
            <Button colorScheme="brand" onClick={() => void prepare(!!link)} isLoading={waiting}>
              {link ? "Copy link" : "Prepare link"}
            </Button>
          ) : proposal ? (
            <Button colorScheme="brand" onClick={() => void open()} isLoading={waiting}>
              {switching ? "Switch organization" : "Open file"}
            </Button>
          ) : (
            <Button colorScheme="brand" onClick={() => void resolve()} isLoading={waiting}>
              Resolve link
            </Button>
          )}
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
