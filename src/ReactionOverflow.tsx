import { Button, HStack, Text } from "@chakra-ui/react";
import { useLayoutEffect, useRef, useState } from "react";
import { fetchReactionPage } from "./reactionOverflowClient";
import {
  ReactionOverflowController,
  reactionScopeKey,
  REACTION_PAGE_SIZE,
  type ReactionOverflowView,
  type ReactionPageFetcher,
  type ReactionScope,
  type ReactionSnapshot,
} from "./reactionOverflowController";

type Props = {
  scope: ReactionScope;
  snapshot: ReactionSnapshot;
  /** True only when the deployed backend supports the opt-in page contract. */
  paged: boolean;
  alignEnd?: boolean;
  onToggle(emoji: string): Promise<void>;
  onAccessLost(): void;
  requestPage?: ReactionPageFetcher;
  /** Shared with the parent's picker; completion follows the deliberate toggle. */
  mutation?: { pending: boolean; review?: boolean; revision: number };
};

/** The parent must mount this inside its keyed, authenticated conversation and
 * pass its lifetime signal/currentness guard. This component performs no
 * automatic tail reads or writes. The existing toggle path remains the owner
 * of authorization, notification and mutation acknowledgements. */
export default function ReactionOverflow(props: Props) {
  return <ScopedReactions key={reactionScopeKey(props.scope)} {...props} />;
}

function ScopedReactions({
  scope, snapshot, paged, alignEnd, onToggle, onAccessLost, requestPage = fetchReactionPage, mutation: sharedMutation,
}: Props) {
  const [view, setView] = useState<ReactionOverflowView>();
  const [mutating, setMutating] = useState(false);
  const controller = useRef<ReactionOverflowController | null>(null);
  const mountedSignal = useRef<AbortSignal | null>(null);
  const mutation = useRef<symbol | null>(null);
  const seenMutation = useRef(sharedMutation?.revision ?? 0);
  const accessLost = useRef(onAccessLost);
  accessLost.current = onAccessLost;
  const liveScope = useRef(scope);
  liveScope.current = scope;

  useLayoutEffect(() => {
    const original = scope;
    const guarded = {
      ...scope,
      isCurrent: () => liveScope.current.signal === original.signal &&
        reactionScopeKey(liveScope.current) === reactionScopeKey(original) && liveScope.current.isCurrent(),
    };
    const instance = new ReactionOverflowController(guarded, snapshot, paged, requestPage, (next) => {
      setView(next);
      if (next.status === "unavailable") accessLost.current();
    });
    controller.current = instance;
    mountedSignal.current = scope.signal;
    setView(instance.view);
    setMutating(false);
    mutation.current = null;
    seenMutation.current = sharedMutation?.revision ?? 0;
    return () => {
      instance.dispose();
      if (controller.current === instance) controller.current = null;
    };
    // Exact scope changes remount the inner component; a new signal still
    // replaces the controller even if the logical identifiers are reused.
  }, [scope.signal, requestPage]);

  useLayoutEffect(() => {
    controller.current?.acceptInitial(snapshot, paged);
  }, [snapshot, paged]);

  useLayoutEffect(() => {
    const instance = controller.current;
    if (!sharedMutation || !instance) return;
    if (sharedMutation.pending || sharedMutation.review) {
      instance.invalidateAfterMutation();
      return;
    }
    if (sharedMutation.revision !== seenMutation.current) {
      seenMutation.current = sharedMutation.revision;
      if (instance.view.paged) void instance.refresh();
    }
  }, [sharedMutation?.pending, sharedMutation?.review, sharedMutation?.revision, scope.signal]);

  async function toggle(emoji: string) {
    const instance = controller.current;
    if (!instance || sharedMutation?.pending || sharedMutation?.review || mutation.current !== null || instance.view.status === "closed" ||
        instance.view.status === "unavailable") return;
    const operation = Symbol();
    mutation.current = operation;
    setMutating(true);
    instance.invalidateAfterMutation();
    try {
      await onToggle(emoji);
    } catch {
      // The caller owns toggle feedback. Read the authoritative prefix after
      // an uncertain result instead of predicting the new selection.
    } finally {
      if (controller.current === instance && mutation.current === operation) {
        if (!sharedMutation && instance.view.paged) await instance.refresh();
        if (controller.current === instance && mutation.current === operation) {
          mutation.current = null;
          setMutating(false);
        }
      }
    }
  }

  let current = false;
  try { current = !scope.signal.aborted && scope.isCurrent(); } catch { /* scoped out */ }
  if (!current || mountedSignal.current !== scope.signal || !view || view.status === "closed") return null;
  if (view.status === "unavailable") return <Text role="status" fontSize="xs">Reactions are no longer accessible.</Text>;
  if (!view.reactions.length && !view.remaining && view.status === "ready") return null;
  const loading = mutating || !!sharedMutation?.pending || view.status === "loading";
  const reviewing = !!sharedMutation?.review;

  return (
    <HStack
      spacing={1}
      mt={1}
      ml={alignEnd ? "auto" : "2px"}
      w="fit-content"
      maxW="100%"
      flexWrap="wrap"
      justify={alignEnd ? "flex-end" : "flex-start"}
      position="relative"
      zIndex={1}
      aria-label="Message reactions"
      role="group"
      aria-busy={loading}
    >
      {view.reactions.map((reaction) => (
        <Button
          key={reaction.emoji}
          size="xs"
          h="auto"
          minH={{ base: "44px", md: "20px" }}
          minW="auto"
          maxW="100%"
          whiteSpace="normal"
          overflowWrap="anywhere"
          px={1.5}
          borderRadius="full"
          variant="solid"
          border="1px solid"
          borderColor={reaction.mine ? "brand.400" : "chat.incomingBorder"}
          bg="surface.panel"
          color="ink.base"
          fontWeight={500}
          fontSize="11px"
          boxShadow="0 1px 2px rgba(0,0,0,0.18)"
          _hover={{ bg: "surface.hover" }}
          aria-pressed={reaction.mine}
          aria-label={`${reaction.emoji} ${reaction.count} reactions`}
          isDisabled={loading || reviewing || view.status === "stale"}
          onClick={() => void toggle(reaction.emoji)}
        >
          {reaction.emoji} {reaction.count}
        </Button>
      ))}
      {reviewing ? <Text fontSize="xs" color="ink.subtle">Review reactions to continue.</Text> : view.status === "stale" ? (
        <>
          <Text fontSize="xs" color="ink.subtle" role="status">Reactions changed. Refresh to see the current list.</Text>
          <Button size="xs" minH={{ base: "44px", md: "24px" }} variant="ghost"
            isDisabled={loading} onClick={() => void controller.current?.refresh()}>
            Refresh reactions
          </Button>
        </>
      ) : view.nextOffset !== null ? (
        <Button size="xs" minH={{ base: "44px", md: "24px" }} variant="ghost" isLoading={!mutating && view.status === "loading"}
          isDisabled={mutating || !!sharedMutation?.pending} loadingText="Loading reactions"
          aria-label={`Load more reactions (${view.remaining} remaining)`}
          onClick={() => void controller.current?.loadMore()}>
          +{view.remaining} more
        </Button>
      ) : null}
      {!reviewing && view.paged && view.reactions.length > REACTION_PAGE_SIZE && view.status !== "stale" && (
        <Button size="xs" minH={{ base: "44px", md: "24px" }} variant="ghost"
          isDisabled={loading} onClick={() => void controller.current?.refresh()}>
          Refresh reactions
        </Button>
      )}
      {!reviewing && view.status === "error" && <Text role="status" color="ink.subtle" fontSize="xs">{view.paged ? "Couldn't load more reactions. Try again." : "Couldn't read reactions."}</Text>}
    </HStack>
  );
}
