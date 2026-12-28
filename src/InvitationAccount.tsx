import {
  Box, Button, Flex, FormControl, FormLabel, Heading, Input, Stack, Text,
} from "@chakra-ui/react";
import { type FormEvent, useEffect, useRef, useState } from "react";

import Logo from "./Logo";
import {
  admittedInvitationName, validInvitationPassword,
  type InvitationEntry, type InvitationEntrySnapshot, type InvitationView,
} from "./invitationRecipient";

type Props = {
  entry: InvitationEntry;
  snapshot: Exclude<InvitationEntrySnapshot, { kind: "workspace" }>;
};

function AccountForm({
  entry, review,
}: { entry: InvitationEntry; review: NonNullable<InvitationView["preview"]> }) {
  const name = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const repeat = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const clear = () => {
    for (const ref of [name, password, repeat]) {
      if (ref.current) ref.current.value = "";
    }
  };
  // A page returned from bfcache must not resurrect credentials, even before
  // React commits the closed invitation snapshot. StrictMode cleanup removes
  // this listener only; it must not abort the page-owned recipient controller.
  useEffect(() => {
    window.addEventListener("pagehide", clear);
    return () => window.removeEventListener("pagehide", clear);
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const chosenName = name.current?.value ?? "";
    const chosenPassword = password.current?.value ?? "";
    if (!admittedInvitationName(chosenName)) {
      setError("Enter a display name of at most 80 UTF-8 bytes.");
      name.current?.focus();
      return;
    }
    if (!validInvitationPassword(chosenPassword)) {
      setError("Use at least 12 characters and no more than 72 UTF-8 bytes.");
      password.current?.focus();
      return;
    }
    if (chosenPassword !== repeat.current?.value) {
      setError("The passwords don't match.");
      repeat.current?.focus();
      return;
    }
    setError("");
    // Uncontrolled inputs: never store passwords in React state. Drop form
    // references before dispatch; send the chosen password unchanged.
    clear();
    void entry.redeem(review, chosenName, chosenPassword).then((result) => {
      const current = entry.getSnapshot();
      if (result.state === "not-started" && current.kind === "invitation" && current.view.state === "previewed" && current.view.preview === review) {
        setError("Account creation wasn't started. Review the invitation again.");
      }
    });
  }

  return (
    <form onSubmit={submit}>
      <Stack spacing={4}>
        <Box
          bg="surface.sunken"
          border="1px solid"
          borderColor="surface.border"
          borderRadius="lg"
          p={3}
        >
          <Stack spacing={3}>
            <Box>
              <Text fontSize="xs" color="ink.muted">Invited username</Text>
              <Text fontWeight={600} overflowWrap="anywhere"><bdi>{review.username}</bdi></Text>
            </Box>
            <Box>
              <Text fontSize="xs" color="ink.muted">Team</Text>
              <Text fontWeight={600} overflowWrap="anywhere"><bdi>{review.org_name}</bdi></Text>
            </Box>
            <Text fontSize="xs" color="ink.muted">
              Expires {new Date(review.expires_at * 1000).toLocaleString()}
            </Text>
          </Stack>
        </Box>
        <Text fontSize="sm" color="ink.muted">
          Check the username and team before creating this account. This invitation
          won't sign you in, switch accounts or join any group automatically.
        </Text>
        <FormControl isRequired>
          <FormLabel fontSize="sm">Display name</FormLabel>
          <Input ref={name} autoComplete="name" />
        </FormControl>
        <FormControl isRequired>
          <FormLabel fontSize="sm">Choose a password</FormLabel>
          <Input ref={password} type="password" autoComplete="new-password" aria-describedby="invite-password-help" />
          <Text id="invite-password-help" fontSize="xs" color="ink.muted" mt={1}>
            At least 12 characters, at most 72 UTF-8 bytes.
          </Text>
        </FormControl>
        <FormControl isRequired>
          <FormLabel fontSize="sm">Confirm password</FormLabel>
          <Input ref={repeat} type="password" autoComplete="new-password" />
        </FormControl>
        {error && <Text role="alert" fontSize="sm" color="state.bad">{error}</Text>}
        <Button type="submit" colorScheme="brand">Create invited account</Button>
        <Button
          type="button"
          variant="ghost"
          onClick={() => { clear(); entry.continueToWorkspace(false); }}
        >
          Return to the workspace without accepting
        </Button>
      </Stack>
    </form>
  );
}

export default function InvitationAccount({ entry, snapshot }: Props) {
  const heading = useRef<HTMLHeadingElement>(null);
  const view = snapshot.kind === "invitation" ? snapshot.view : null;
  const state = view?.state ?? "blocked";
  useEffect(() => { heading.current?.focus(); }, [state]);

  const title = state === "previewed" ? "Set up your invited account" :
    state === "created" ? "Your account is ready" :
    state === "uncertain" ? "Account creation not confirmed" :
    state === "unavailable" || state === "rejected" || state === "closed" || state === "blocked"
      ? "Invitation unavailable" : "You've received an invitation";
  return (
    <Flex
      as="main"
      minH="100dvh"
      align="center"
      justify="center"
      px={{ base: 4, sm: 6 }}
      py={8}
      bg="surface.bg"
      color="ink.base"
    >
      <Stack w="full" maxW="420px" spacing={5}>
        <Logo size={38} />
        <Box>
          <Text textStyle="eyebrow" color="accent.base" mb={2}>Restricted access</Text>
          <Heading as="h1" ref={heading} tabIndex={-1} size="md" letterSpacing="-0.025em">
            {title}
          </Heading>
        </Box>
        <Box bg="surface.panel" border="1px solid" borderColor="surface.border" borderRadius="xl" p={{ base: 4, sm: 5 }} boxShadow="pop">
          {state === "blocked" ? (
            <Text role="alert" fontSize="sm">
              The invitation address couldn't be safely cleared. Close this page
              and open your trusted workspace address in a fresh tab. If you already tried
              to create the account, sign in with the chosen credentials before
              asking for another private invitation link.
            </Text>
          ) : state === "previewed" && view?.preview ? (
            <AccountForm entry={entry} review={view.preview} />
          ) : (
            <Stack spacing={4}>
              {state === "captured" && (
                <>
                  <Text fontSize="sm" color="ink.muted">
                    Preview the invitation to see the designated username and team.
                    Opening or previewing this link does not create an account.
                  </Text>
                  <Button colorScheme="brand" onClick={() => { void entry.preview(); }}>
                    Preview invitation
                  </Button>
                </>
              )}
              {state === "previewing" && (
                <Text role="status" fontSize="sm">Checking the invitation…</Text>
              )}
              {state === "error" && (
                <>
                  <Text role="alert" fontSize="sm">{view?.message}</Text>
                  <Button colorScheme="brand" onClick={() => { void entry.preview(); }}>
                    Try preview again
                  </Button>
                </>
              )}
              {state === "redeeming" && (
                <>
                  <Text role="status" fontSize="sm">Creating the invited account…</Text>
                  <Text fontSize="sm" color="ink.muted">
                    Stopping the wait won't undo an account that the server has already created.
                  </Text>
                  <Button variant="ghost" onClick={entry.stopWaiting}>Stop waiting</Button>
                </>
              )}
              {(state === "created" || state === "uncertain") && (
                <>
                  <Text role="status" fontSize="sm">{view?.message}</Text>
                  {view?.username && (
                    <Text fontSize="sm" overflowWrap="anywhere">Username: <bdi>{view.username}</bdi></Text>
                  )}
                  <Text fontSize="sm" color="ink.muted">
                    If another account is already signed in, sign out of that account first.
                    This invitation will not switch accounts or reuse your password automatically.
                  </Text>
                  <Button colorScheme="brand" onClick={() => entry.continueToWorkspace(true)}>
                    Continue to sign in
                  </Button>
                </>
              )}
              {(state === "unavailable" || state === "closed" || state === "rejected") && (
                <Text role="alert" fontSize="sm">{view?.message ?? "Invitation unavailable. Ask your administrator."}</Text>
              )}
              {state !== "redeeming" && state !== "created" && state !== "uncertain" && (
                <Button variant="ghost" onClick={() => entry.continueToWorkspace(false)}>
                  Return to the workspace without accepting
                </Button>
              )}
            </Stack>
          )}
        </Box>
      </Stack>
    </Flex>
  );
}
