import {
  Box,
  Button,
  FormControl,
  FormLabel,
  HStack,
  Icon,
  IconButton,
  Input,
  Modal,
  ModalBody,
  ModalCloseButton,
  ModalContent,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  Text,
  VStack,
  useDisclosure,
  useToast,
} from "@chakra-ui/react";
import { useLayoutEffect, useRef, useState } from "react";
import { LuChartColumn, LuPlus, LuX } from "react-icons/lu";

import { createGroupPoll, voteGroupPoll, withdrawGroupPollVote } from "./api";
import type { ChatPoll } from "./api";
import { createMessageDeliveryGuard } from "./chatMessageDelivery";
import { chatAccessLost } from "./chatSessionScope";
import { createChatCopyAction } from "./chatCopyAction";
import { groupPollResults, pollVoteCount } from "./groupPollResults";

const bytes = (s: string) => new TextEncoder().encode(s).length;
function bounded(value: string, max: number) {
  return (
    value.trim().length > 0 &&
    bytes(value.trim()) <= max &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(value.trim())
  );
}

export function validPollDraft(question: string, options: string[]) {
  const labels = options.map((s) => s.trim().toLowerCase());
  return (
    bounded(question, 500) &&
    options.length >= 2 &&
    options.length <= 6 &&
    options.every((s) => bounded(s, 160)) &&
    new Set(labels).size === labels.length
  );
}

// A request may finish in its original room after navigation. Abort on
// unmount, never start a second mutation, and never update the departed UI.
function usePollRequest() {
  const active = useRef(false);
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      pending.current?.abort();
      pending.current = null;
    };
  }, []);
  function start() {
    if (!active.current || pending.current) return null;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    return request;
  }
  function current(request: AbortController) {
    return (
      active.current && pending.current === request && !request.signal.aborted
    );
  }
  function finish(request: AbortController) {
    if (current(request)) {
      pending.current = null;
      setBusy(false);
    }
  }
  return { busy, start, current, finish };
}

export function CreatePollButton({
  groupId,
  refreshGroup,
  onDenied,
  disabled,
}: {
  groupId: number;
  refreshGroup: () => Promise<boolean>;
  onDenied: () => void;
  disabled?: boolean;
}) {
  const { isOpen, onOpen, onClose } = useDisclosure();
  const [question, setQuestion] = useState("");
  const [options, setOptions] = useState(["", ""]);
  const [delivery] = useState(createMessageDeliveryGuard);
  const [notice, setNotice] = useState<"unconfirmed" | "offline" | null>(null);
  const request = usePollRequest();
  const toast = useToast();
  const valid = validPollDraft(question, options);
  function dismiss() {
    if (request.busy) return;
    setQuestion("");
    setOptions(["", ""]);
    onClose();
  }
  async function create() {
    if (disabled || !valid || delivery.phase !== "ready") return;
    const op = request.start();
    if (!op) return;
    try {
      const result = await delivery.post(async () => {
        await createGroupPoll(groupId, question.trim(), options.map((s) => s.trim()), op.signal);
      });
      if (!request.current(op) || result === "blocked") return;
      if (result === "unconfirmed") {
        // A lost acknowledgement may follow a committed insert. Never leave a
        // filled-out Post button ready to dispatch the same poll again.
        setNotice("unconfirmed");
        setQuestion("");
        setOptions(["", ""]);
        return;
      }
      setQuestion("");
      setOptions(["", ""]);
      onClose();
      void refreshGroup();
    } catch (error) {
      if (!request.current(op)) return;
      if (chatAccessLost(error)) { onDenied(); return; }
      toast({ title: "Poll not posted", description: "Review the question and options.", status: "error", duration: 3500 });
    } finally {
      request.finish(op);
    }
  }
  async function review() {
    if (disabled || delivery.phase !== "unconfirmed") return;
    const op = request.start();
    if (!op) return;
    try {
      const fresh = await delivery.refresh(refreshGroup);
      if (!request.current(op)) return;
      if (!fresh) { setNotice("offline"); return; }
      setNotice(null);
      onClose();
      toast({ title: "Group refreshed", description: "Look for your poll before starting another. Nothing was reposted.", status: "info", duration: 5000 });
    } finally {
      request.finish(op);
    }
  }
  return (
    <>
      <IconButton
        aria-label="Create group poll"
        title="Create group poll"
        icon={<Icon as={LuChartColumn} />}
        variant="ghost"
        type="button"
        size="sm"
        color="ink.muted"
        isDisabled={disabled}
        onClick={onOpen}
      />
      <Modal
        isOpen={isOpen}
        onClose={dismiss}
        isCentered
        closeOnEsc={!request.busy}
        closeOnOverlayClick={!request.busy}
        size="sm"
      >
        <ModalOverlay />
        <ModalContent>
          <ModalHeader>Create group poll</ModalHeader>
          <ModalCloseButton isDisabled={request.busy} />
          <ModalBody>
            {notice ? (
              <Text role="status">
                {notice === "offline" ? "Could not refresh this group. " : "Poll creation was not confirmed. "}
                Your poll may already be in the group. Refresh and check before posting another.
              </Text>
            ) : <VStack align="stretch" spacing={3}>
              <Text fontSize="sm" color="ink.muted">
                One choice per person. Members can change their own vote;
                results are shared as totals only.
              </Text>
              <FormControl isRequired>
                <FormLabel>Question</FormLabel>
                <Input
                  value={question}
                  maxLength={500}
                  isDisabled={request.busy}
                  onChange={(e) => setQuestion(e.target.value)}
                />
              </FormControl>
              {options.map((label, i) => (
                <FormControl key={i} isRequired>
                  <FormLabel>Option {i + 1}</FormLabel>
                  <HStack>
                    <Input
                      value={label}
                      maxLength={160}
                      isDisabled={request.busy}
                      onChange={(e) =>
                        setOptions((prev) =>
                          prev.map((old, j) =>
                            j === i ? e.target.value : old,
                          ),
                        )
                      }
                    />
                    {options.length > 2 && (
                      <IconButton
                        aria-label={`Remove option ${i + 1}`}
                        icon={<Icon as={LuX} />}
                        size="sm"
                        variant="ghost"
                        type="button"
                        isDisabled={request.busy}
                        onClick={() =>
                          setOptions((prev) => prev.filter((_, j) => j !== i))
                        }
                      />
                    )}
                  </HStack>
                </FormControl>
              ))}
              {options.length < 6 && (
                <Button
                  leftIcon={<Icon as={LuPlus} />}
                  variant="ghost"
                  type="button"
                  size="sm"
                  isDisabled={request.busy}
                  onClick={() => setOptions((prev) => [...prev, ""])}
                >
                  Add option
                </Button>
              )}
              <Text fontSize="xs" color="ink.muted">
                Use 2–6 distinct options. The question and options cannot be
                edited after posting.
              </Text>
            </VStack>}
          </ModalBody>
          <ModalFooter gap={2}>
            <Button
              variant="ghost"
              type="button"
              onClick={dismiss}
              isDisabled={request.busy}
            >
              {notice ? "Close" : "Cancel"}
            </Button>
            <Button
              colorScheme="brand"
              type="button"
              onClick={notice ? review : create}
              isDisabled={disabled || (!notice && !valid)}
              isLoading={request.busy}
            >
              {notice ? "Refresh group" : "Post poll"}
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </>
  );
}

export function PollCard({
  groupId,
  messageId,
  question,
  poll,
  onChanged,
  enabled,
}: {
  groupId: number;
  messageId: number;
  question: string;
  poll: ChatPoll;
  onChanged: () => void;
  enabled: boolean;
}) {
  const request = usePollRequest();
  const toast = useToast();
  const results = groupPollResults(question, poll.options);
  const [copyAction] = useState(createChatCopyAction);
  const [copying, setCopying] = useState(false);
  useLayoutEffect(() => {
    setCopying(false);
    return () => copyAction.invalidate();
  }, [copyAction, groupId, messageId]);
  function copyResults() {
    if (!enabled) return;
    void copyAction.copy(results.copyText, () => navigator.clipboard, phase => {
      setCopying(phase === "pending");
      if (phase === "copied") toast({ title: "Poll results copied", status: "success", duration: 1500 });
      if (phase === "failed") toast({ title: "Could not copy poll results",
        description: "Select the results and copy them manually.", status: "error", duration: 3500 });
    });
  }
  async function choose(position: number | null) {
    if (!enabled || poll.my_choice === position) return;
    const op = request.start();
    if (!op) return;
    try {
      if (position == null) await withdrawGroupPollVote(groupId, messageId, op.signal);
      else await voteGroupPoll(groupId, messageId, position, op.signal);
      if (request.current(op)) onChanged();
    } catch {
      if (request.current(op)) {
        // The request may already have changed the poll. Read the current
        // tallies; do not predict the result or replay the write.
        onChanged();
        toast({
          title: position == null ? "Could not confirm vote withdrawal" : "Could not confirm vote",
          description: "Check your current choice before changing it again.",
          status: "error",
          duration: 3500,
        });
      }
    } finally {
      request.finish(op);
    }
  }
  return (
    <Box minW="min(180px, 100%)" as="section" aria-label="Group poll">
      <HStack spacing={1.5} mb={1}>
        <Icon as={LuChartColumn} />
        <Text fontSize="xs" fontWeight={700}>
          Poll
        </Text>
      </HStack>
      <Text fontWeight={600} mb={2} overflowWrap="anywhere">
        {question}
      </Text>
      <VStack
        align="stretch"
        spacing={1.5}
        role="group"
        aria-label="Poll options"
      >
        {results.rows.map((option) => (
          <Button
            key={option.position}
            type="button"
            variant="outline"
            size="sm"
            w="full"
            h="auto"
            minH="36px"
            whiteSpace="normal"
            justifyContent="space-between"
            gap={2}
            px={2}
            py={1.5}
            aria-pressed={poll.my_choice === option.position}
            isDisabled={!enabled || request.busy}
            onClick={() => choose(option.position)}
            color="inherit"
            borderColor="currentColor"
          >
            <VStack as="span" align="stretch" spacing={1} w="full" minW={0}>
              <HStack as="span" align="start" justify="space-between" gap={2}>
                <Text as="span" flex={1} minW={0} textAlign="left" overflowWrap="anywhere">
                  {poll.my_choice === option.position ? "✓ " : ""}
                  {option.label}
                  {option.lead && <Text as="span" display="block" fontSize="xs" fontWeight="normal">
                    {option.lead}
                  </Text>}
                </Text>
                <Box as="span" flexShrink={0} textAlign="right" fontSize="xs" sx={{ fontVariantNumeric: "tabular-nums" }}>
                  <Text as="span" display="block">{pollVoteCount(option.votes)}</Text>
                  {option.shareLabel != null && <Text as="span" display="block">{option.shareLabel}</Text>}
                </Box>
              </HStack>
              <Box as="span" display="block" aria-hidden="true" w="full" h="5px"
                border="1px solid" borderColor="currentColor" borderRadius="full" overflow="hidden">
                <Box as="span" display="block" h="full" w={`${option.share}%`} bg="currentColor" />
              </Box>
            </VStack>
          </Button>
        ))}
      </VStack>
      <HStack mt={2} align="center" justify="space-between" flexWrap="wrap">
        <Text fontSize="xs" opacity={0.85} role="status">
          {results.totalLabel} ·{" "}
          {poll.my_choice == null ? "Choose one" : "You can change or withdraw your vote"}
        </Text>
        <Button type="button" size="xs" variant="ghost" minH={{base:"44px",md:"24px"}}
          color="inherit" isDisabled={!enabled} aria-busy={copying}
          aria-disabled={!enabled || copying} onClick={copyResults}>
          Copy poll results
        </Button>
        {poll.my_choice != null && <Button type="button" size="xs" variant="ghost"
          minH={{base:"44px",md:"24px"}} color="inherit"
          isDisabled={!enabled || request.busy}
          aria-label="Withdraw your vote" onClick={() => choose(null)}>
          Withdraw vote
        </Button>}
      </HStack>
    </Box>
  );
}
