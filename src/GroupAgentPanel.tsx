import {
  Badge,
  Box,
  Button,
  Flex,
  Icon,
  IconButton,
  Input,
  Modal,
  ModalBody,
  ModalCloseButton,
  ModalContent,
  ModalHeader,
  ModalOverlay,
  Spinner,
  Text,
  Textarea,
  Tooltip,
  useDisclosure,
} from "@chakra-ui/react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { LuBot, LuCopy, LuRefreshCw } from "react-icons/lu";

import { FetchError } from "./crypto";
import {
  type AgentAction,
  type AgentStatus,
  type AgentTurn,
  MAX_AGENT_PROMPT_BYTES,
  getGroupAgent,
  groupAgentAction,
  promptBytes,
} from "./groupAgentApi";

type Props = { groupId: number; canManage: boolean; requesterId?: number };
type Pairing = { pairing_token: string; expires_at: number };
const POLL_MS = 4000;
const now = () => Math.floor(Date.now() / 1000);

function failure(error: unknown, action: boolean) {
  const status = error instanceof FetchError ? error.status : null;
  if (status === 401)
    return "Your session has ended. Sign in again to continue.";
  if (status === 403)
    return "You no longer have permission for this action or group.";
  if (status === 409)
    return "The agent or request has changed. Check its current status before trying again.";
  if (status === 400)
    return "The server rejected the request. Check the status and message length.";
  return action
    ? "The result of this action could not be confirmed. Refresh the status before trying again."
    : "Couldn't load the agent status. Try refreshing.";
}

const turnLabel: Record<AgentTurn["state"], string> = {
  queued: "Waiting for runner",
  claimed: "Claimed by runner",
  completed: "Response received",
  cancelled: "Request cancelled or expired",
};

function TurnCard({
  turn,
  canCancel,
  busy,
  cancel,
}: {
  turn: AgentTurn;
  canCancel: boolean;
  busy: boolean;
  cancel: () => void;
}) {
  return (
    <Box
      border="1px solid"
      borderColor="surface.border"
      bg="surface.panel2"
      borderRadius="lg"
      p={3}
    >
      <Flex align="center" gap={2} justify="space-between" wrap="wrap">
        <Text textStyle="eyebrow">Latest group request</Text>
        <Badge
          colorScheme={turn.state === "completed" ? "brand" : "gray"}
          variant="subtle"
        >
          {turnLabel[turn.state]}
        </Badge>
      </Flex>
      <Text mt={2} fontSize="sm" whiteSpace="pre-wrap" overflowWrap="anywhere">
        {turn.prompt}
      </Text>
      {turn.state === "completed" && turn.response !== null && (
        <Box borderTop="1px solid" borderColor="surface.border" mt={3} pt={3}>
          <Flex align="center" gap={2} mb={1.5}>
            <Icon as={LuBot} color="brand.400" />
            <Text fontSize="xs" fontWeight={600}>
              External agent
            </Text>
          </Flex>
          <Text fontSize="sm" whiteSpace="pre-wrap" overflowWrap="anywhere">
            {turn.response}
          </Text>
        </Box>
      )}
      {canCancel && (turn.state === "queued" || turn.state === "claimed") && (
        <Button
          mt={3}
          size="xs"
          variant="outline"
          isDisabled={busy}
          onClick={cancel}
        >
          Cancel request
        </Button>
      )}
    </Box>
  );
}

/** Mount only inside the open modal. Neither idle chat nor DMs poll the agent.
 * Keying this body by group at the call site removes all room-local data before
 * a different room can render. No token is kept in storage or in a URL. */
function AgentSession({ groupId, canManage, requesterId }: Props) {
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(true);
  const [readError, setReadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [copied, setCopied] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const lifecycle = useRef({
    active: false,
    writing: false,
    read: null as AbortController | null,
    write: null as AbortController | null,
  });
  const managerRef = useRef(canManage);
  managerRef.current = canManage;

  useLayoutEffect(() => {
    const run = lifecycle.current;
    run.active = true;
    return () => {
      run.active = false;
      run.read?.abort();
      run.write?.abort();
      run.read = null;
      run.write = null;
      run.writing = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const run = lifecycle.current;
    if (!run.active || run.writing || run.read) return;
    const controller = new AbortController();
    run.read = controller;
    setReading(true);
    try {
      const next = await getGroupAgent(groupId, controller.signal);
      if (!run.active || run.read !== controller || controller.signal.aborted)
        return;
      setStatus(next);
      setReadError("");
      if (next.state === "not_enrolled") setConfirmRevoke(false);
      setPairing((current) =>
        next.state === "awaiting_pairing" &&
        managerRef.current &&
        current &&
        current.expires_at > now() &&
        (next.expires_at == null || current.expires_at === next.expires_at)
          ? current
          : null,
      );
    } catch (error) {
      if (!run.active || run.read !== controller || controller.signal.aborted)
        return;
      setStatus(null);
      setPairing(null);
      setConfirmRevoke(false);
      setReadError(failure(error, false));
      if (
        error instanceof FetchError &&
        (error.status === 401 || error.status === 403)
      )
        setDraft("");
    } finally {
      if (run.active && run.read === controller) {
        run.read = null;
        setReading(false);
      }
    }
  }, [groupId]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);
  useEffect(() => {
    if (!canManage) {
      setPairing(null);
      setConfirmRevoke(false);
    }
  }, [canManage]);
  useEffect(() => {
    setCopied(false);
    if (!pairing) return;
    const delay = Math.max(0, (pairing.expires_at - Date.now() / 1000) * 1000);
    const timer = window.setTimeout(
      () => setPairing(null),
      Math.min(delay, 2147483647),
    );
    return () => window.clearTimeout(timer);
  }, [pairing]);

  async function perform(action: AgentAction) {
    const run = lifecycle.current;
    if (!run.active || run.writing || !status) return;
    if (
      (action.action === "enroll" || action.action === "revoke") &&
      !managerRef.current
    )
      return;
    run.writing = true;
    run.read?.abort();
    run.read = null;
    const controller = new AbortController();
    run.write = controller;
    setBusy(true);
    setActionError("");
    setConfirmRevoke(false);
    if (action.action === "revoke") setPairing(null);
    try {
      const result = await groupAgentAction(groupId, action, controller.signal);
      if (!run.active || run.write !== controller || controller.signal.aborted)
        return;
      if (
        "pairing_token" in result &&
        managerRef.current &&
        result.expires_at > now()
      )
        setPairing(result);
      if (action.action === "ask") setDraft("");
    } catch (error) {
      if (!run.active || run.write !== controller || controller.signal.aborted)
        return;
      setActionError(failure(error, true));
      if (
        error instanceof FetchError &&
        (error.status === 401 || error.status === 403)
      ) {
        setPairing(null);
        setDraft("");
      }
    } finally {
      if (run.active && run.write === controller) {
        run.write = null;
        run.writing = false;
        // Don't leave any old controls enabled until the authoritative GET has
        // finished, even when a POST failed after the server received it.
        setStatus(null);
        await refresh();
        if (run.active) setBusy(false);
      }
    }
  }

  const pairToken =
    canManage && pairing && pairing.expires_at > now() ? pairing : null;
  const bytes = promptBytes(draft);
  const turn = status?.turn;
  const pending = turn?.state === "queued" || turn?.state === "claimed";
  const canCancel = !!turn && (canManage || requesterId === turn.requester_id);
  const paired = status?.state === "paired";

  return (
    <Flex direction="column" gap={4}>
      <Text color="ink.muted" fontSize="sm">
        Connect a trusted runner implementing the external-agent API, then send
        a request explicitly. Your chat, files and other rooms are not included.
        Only the latest request is shown; it expires and is not durable chat
        history.
      </Text>
      <Box
        border="1px solid"
        borderColor="surface.border"
        bg="surface.panel"
        borderRadius="lg"
        p={3}
      >
        <Flex align="center" gap={2} justify="space-between">
          <Text textStyle="eyebrow">Runner pairing</Text>
          <IconButton
            aria-label="Refresh agent status"
            icon={<LuRefreshCw />}
            variant="ghost"
            size="xs"
            isDisabled={busy || reading}
            onClick={() => void refresh()}
          />
        </Flex>
        <Box aria-live="polite" aria-atomic="true" mt={2}>
          {status ? (
            <>
              <Text fontSize="sm" fontWeight={600}>
                {paired
                  ? "Paired"
                  : status.state === "awaiting_pairing"
                    ? "Awaiting pairing"
                    : "Not enrolled"}
              </Text>
              <Text fontSize="xs" mt={1} color="ink.muted">
                {paired
                  ? "A runner was registered. This does not indicate whether it is online."
                  : status.state === "awaiting_pairing"
                    ? "A runner must complete pairing before members can ask."
                    : canManage
                      ? "Create a one-time pairing token to enroll a runner."
                      : "A group manager can enroll a runner."}
              </Text>
            </>
          ) : reading && !readError ? (
            <Flex align="center" gap={2}>
              <Spinner size="xs" />
              <Text fontSize="sm">Checking status…</Text>
            </Flex>
          ) : null}
        </Box>
        {canManage && status?.state === "not_enrolled" && (
          <Button
            size="sm"
            mt={3}
            colorScheme="brand"
            isDisabled={busy}
            onClick={() => void perform({ action: "enroll" })}
          >
            Create pairing token
          </Button>
        )}
        {canManage && !pairToken && status?.state === "awaiting_pairing" && (
          <Text fontSize="xs" color="ink.muted" mt={2}>
            The one-time token is no longer visible here. Revoke and re-enroll
            if pairing did not finish.
          </Text>
        )}
        {pairToken && status?.state === "awaiting_pairing" && (
          <Box mt={3}>
            <Text fontSize="xs" color="ink.muted" mb={2}>
              Copy this one-time token into your trusted runner. Use it only for
              pairing with the runner API; do not share it in chat. It
              disappears when this dialog closes or pairing expires.
            </Text>
            <Flex gap={2} align="center">
              <Input
                size="sm"
                aria-label="One-time pairing token"
                value={pairToken.pairing_token}
                readOnly
                autoComplete="off"
                spellCheck={false}
                fontFamily="mono"
                minW={0}
              />
              <Button
                size="sm"
                variant="outline"
                flexShrink={0}
                leftIcon={<LuCopy />}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(
                      pairToken.pairing_token,
                    );
                    if (lifecycle.current.active) setCopied(true);
                  } catch {
                    if (lifecycle.current.active) setCopied(false);
                  }
                }}
              >
                {copied ? "Copied" : "Copy"}
              </Button>
            </Flex>
          </Box>
        )}
        {canManage &&
          status &&
          status.state !== "not_enrolled" &&
          (confirmRevoke ? (
            <Box mt={3}>
              <Text fontSize="xs" mb={2} color="ink.muted">
                Revoking ends this runner's access and cancels its pending
                request.
              </Text>
              <Flex gap={2} wrap="wrap">
                <Button
                  size="xs"
                  colorScheme="red"
                  isDisabled={busy}
                  onClick={() => void perform({ action: "revoke" })}
                >
                  Confirm revoke
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => setConfirmRevoke(false)}
                >
                  Keep pairing
                </Button>
              </Flex>
            </Box>
          ) : (
            <Button
              mt={3}
              size="xs"
              variant="ghost"
              color="state.bad"
              isDisabled={busy}
              onClick={() => setConfirmRevoke(true)}
            >
              Revoke pairing
            </Button>
          ))}
      </Box>
      {readError && (
        <Text role="alert" color="state.bad" fontSize="sm">
          {readError}
        </Text>
      )}
      {actionError && (
        <Text role="alert" color="state.bad" fontSize="sm">
          {actionError}
        </Text>
      )}
      {turn && (
        <TurnCard
          turn={turn}
          canCancel={canCancel}
          busy={busy}
          cancel={() => void perform({ action: "cancel", turn_id: turn.id })}
        />
      )}
      {paired && (
        <Box
          as="form"
          onSubmit={(e: FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            if (
              busy ||
              pending ||
              !draft.trim() ||
              bytes > MAX_AGENT_PROMPT_BYTES
            )
              return;
            void perform({ action: "ask", prompt: draft });
          }}
        >
          <Text
            as="label"
            htmlFor="group-agent-request"
            fontSize="sm"
            fontWeight={600}
          >
            Ask the external agent
          </Text>
          <Text color="ink.muted" fontSize="xs" mt={1}>
            Your request and the reply will be visible to members of this group.
          </Text>
          <Textarea
            id="group-agent-request"
            aria-describedby="group-agent-byte-count"
            mt={2}
            rows={4}
            placeholder="Enter a question or task…"
            value={draft}
            maxLength={MAX_AGENT_PROMPT_BYTES}
            resize="vertical"
            isInvalid={bytes > MAX_AGENT_PROMPT_BYTES}
            onChange={(e) => setDraft(e.target.value)}
          />
          <Flex justify="space-between" align="center" mt={2} gap={2}>
            <Text
              id="group-agent-byte-count"
              fontSize="xs"
              color={
                bytes > MAX_AGENT_PROMPT_BYTES ? "state.bad" : "ink.subtle"
              }
            >
              {bytes.toLocaleString()} /{" "}
              {MAX_AGENT_PROMPT_BYTES.toLocaleString()} bytes
            </Text>
            <Button
              type="submit"
              colorScheme="brand"
              size="sm"
              isDisabled={
                busy ||
                pending ||
                !draft.trim() ||
                bytes > MAX_AGENT_PROMPT_BYTES
              }
            >
              Ask agent
            </Button>
          </Flex>
          {pending && (
            <Text fontSize="xs" mt={2} color="ink.muted">
              One request at a time. Wait for this turn or cancel it.
            </Text>
          )}
        </Box>
      )}
    </Flex>
  );
}

export default function GroupAgentPanel(props: Props) {
  const { isOpen, onOpen, onClose } = useDisclosure();
  return (
    <>
      <Tooltip label="External agent" openDelay={300}>
        <IconButton
          aria-label="External agent"
          icon={<LuBot />}
          size="sm"
          variant="ghost"
          color="brand.400"
          onClick={onOpen}
        />
      </Tooltip>
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        size="lg"
        scrollBehavior="inside"
      >
        <ModalOverlay />
        <ModalContent maxW="min(520px, calc(100vw - 24px))">
          <ModalHeader>
            <Flex align="center" gap={2}>
              <Icon as={LuBot} color="brand.400" />
              <Text>External agent</Text>
            </Flex>
          </ModalHeader>
          <ModalCloseButton aria-label="Close external agent" />
          <ModalBody pb={5}>
            {isOpen && <AgentSession key={props.groupId} {...props} />}
          </ModalBody>
        </ModalContent>
      </Modal>
    </>
  );
}
