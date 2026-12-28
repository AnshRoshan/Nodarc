import { Box, Button, Flex, Text } from "@chakra-ui/react";
import { type ComponentType, type ReactNode, useCallback, useEffect, useState, useSyncExternalStore } from "react";

import InvitationAccount from "./InvitationAccount";
import type { InvitationEntry } from "./invitationRecipient";
import Landing from "./Landing";
import Loader from "./Loader";
import Login from "./Login";
import Logo from "./Logo";

type AuthState = "loading" | "out" | "in" | "offline";

// Fetch authenticated workspace code only after a successful session response
// or explicit sign-in. A failed chunk download is a loading problem, not a
// signed-out state; give the user a reload action rather than a blank screen.
function AuthenticatedWorkspace() {
  const [App, setApp] = useState<ComponentType | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void import("./authenticatedApp")
      .then(({ default: Workspace }) => {
        if (active) setApp(() => Workspace);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => { active = false; };
  }, []);
  if (failed) {
    return (
      <Flex direction="column" align="center" justify="center" minH="100dvh"
        px={6} gap={4} bg="surface.bg" color="ink.base" textAlign="center">
        <Text role="alert">Couldn't load your workspace. Check your connection and reload.</Text>
        <Button colorScheme="brand" onClick={() => window.location.reload()}>Reload workspace</Button>
      </Flex>
    );
  }
  return App ? <App /> : <Loader />;
}

// Gates the entire app. Unauthenticated visitors get the public landing page;
// the login form (and nothing else — no shell, no data, no routes) appears
// only after they click Sign in.
function SessionGate({ initialSignIn }: { initialSignIn: boolean }) {
  const [state, setState] = useState<AuthState>("loading");
  const [showLogin, setShowLogin] = useState(initialSignIn);

  const check = useCallback(() => {
    setState("loading");
    fetch("/api/me", { credentials: "include" })
      .then((res) => {
        if (res.ok) {
          setState("in");
          return;
        }
        // A 401 or 403 is a real answer about this session. Anything else is
        // the server's trouble — a 503 "database busy" while housekeeping holds
        // the storage connection, or a 500 — and treating that as "signed out"
        // discards a valid session and shows an authenticated user a marketing
        // page in the middle of their work.
        setState(res.status === 401 || res.status === 403 ? "out" : "offline");
      })
      // A rejected fetch is "the server could not be reached", which is a
      // different fact from "this session is not signed in". Telling an
      // installed, signed-in user who is merely offline that they are looking at
      // a marketing page reads as though their workspace had been deleted.
      .catch(() => setState("offline"));
  }, []);

  useEffect(() => {
    check();
  }, [check]);

  if (state === "loading") {
    return <Loader />;
  }

  if (state === "offline") {
    return (
      <Flex
        direction="column"
        align="center"
        justify="center"
        minH="100dvh"
        px={6}
        gap={4}
        bg="surface.bg"
        color="ink.base"
        textAlign="center"
      >
        <Logo size={44} />
        <Text fontSize="lg" fontWeight={700} letterSpacing="-0.01em">
          Your server isn't answering
        </Text>
        <Box maxW="380px">
          <Text fontSize="sm" color="ink.muted" lineHeight={1.6}>
            Your workspace stores documents on its server, so nothing opens while
            it is unreachable or busy. Nothing has been lost and you are still
            signed in — try again in a moment.
          </Text>
        </Box>
        <Button colorScheme="brand" size="sm" onClick={check}>
          Try again
        </Button>
      </Flex>
    );
  }

  if (state === "out") {
    return showLogin ? (
      <Login
        onBack={() => setShowLogin(false)}
        onSuccess={() => setState("in")}
      />
    ) : (
      <Landing onSignIn={() => setShowLogin(true)} />
    );
  }

  return <AuthenticatedWorkspace />;
}

// Invitation links do not run the session check or mount any workspace,
// landing or service worker UI. The page-owned entry survives StrictMode's
// subscription cleanup, without capturing a second token or replaying a POST.
function AuthGate({ invitation, children }: { invitation: InvitationEntry; children?: ReactNode }) {
  const snapshot = useSyncExternalStore(invitation.subscribe, invitation.getSnapshot);
  if (snapshot.kind !== "workspace") {
    return <InvitationAccount entry={invitation} snapshot={snapshot} />;
  }
  return (
    <>
      <SessionGate initialSignIn={snapshot.signIn} />
      {children}
    </>
  );
}

export default AuthGate;
