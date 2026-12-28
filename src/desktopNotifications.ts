import { BRAND } from "./brand.ts";
// Desktop alerts use the already-authorized overview, not a new channel or
// service worker. Keep browser permission separate from explicit local opt-in.
export type BrowserPermission = NotificationPermission | "unavailable";

export function desktopPreferenceKey(scope?: string) {
  return `cortex-desktop-alert-opt-in-v1:${scope ?? "unresolved"}`;
}

export function browserNotificationPermission(): BrowserPermission {
  if (
    typeof window === "undefined" ||
    !window.isSecureContext ||
    typeof window.Notification !== "function" ||
    typeof window.Notification.requestPermission !== "function"
  ) {
    return "unavailable";
  }
  return window.Notification.permission;
}

export function appInBackground(hidden: boolean, focused: boolean) {
  return hidden || !focused;
}

// First sighting only seeds the watermark. Advance even when muted, when our
// own message arrives, or when the message was already read. Never replay it.
export function advanceNotificationWatermark(
  seen: Record<string, number>,
  key: string,
  id: number,
) {
  if (!Number.isSafeInteger(id) || id < 0) return false;
  const previous = seen[key];
  if (previous == null || id > previous) seen[key] = id;
  return previous != null && id > previous;
}

type Person = { id: number; name: string; email: string };
function aliases(person: Person) {
  return Array.from(
    new Set(
      [person.name.trim(), person.email.split("@")[0]]
        .map((alias) => alias.toLowerCase())
        .filter(
          (alias) =>
            alias &&
            !alias.includes("@") &&
            !/[\r\n\t]/.test(alias) &&
            !/^(everyone|here|channel)\b/i.test(alias),
        ),
    ),
  );
}

// The overview contains a short plain-text preview, not resolved user IDs.
// Match only an explicit standalone alias that is unique in the known roster,
// or a group broadcast. Don't treat an email, link destination, code example,
// or a prefix of a longer handle as an actual mention.
export function notificationMention(
  body: string | null,
  viewer: Person | undefined,
  roster: Person[],
  group: boolean,
) {
  if (!body) return false;
  const own = viewer
    ? aliases(viewer).filter(
        (alias) =>
          !roster.some(
            (person) =>
              person.id !== viewer.id && aliases(person).includes(alias),
          ),
      )
    : [];
  const mine = new Set(group ? [...own, "everyone", "here", "channel"] : own);
  if (!mine.size) return false;
  // Match the longest recognized alias first; "@Ann Lee" must not alert Ann
  // merely because their shorter handle appears at the beginning.
  const tokens = Array.from(
    new Set([...roster.flatMap(aliases), ...Array.from(mine)]),
  ).sort((a, b) => b.length - a.length);
  const plain = body
    .replace(/`{3}[\s\S]*?(?:`{3}|$)/g, " ")
    .replace(/`[^`]*(?:`|$)/g, " ")
    .replace(/!?\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/https?:\/\/\S+/gi, " ");
  const escape = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    "(?:^|[\\s([{])@(" +
      tokens.map(escape).join("|") +
      ")(?=$|[\\s,!?;:)\\]}]|[.](?=$|[\\s,!?;:)\\]}]))",
    "gi",
  );
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(plain))) {
    if (mine.has(match[1].toLowerCase())) return true;
  }
  return false;
}

export function shouldDeliverDesktop(input: {
  enabled: boolean;
  permission: BrowserPermission;
  hidden: boolean;
  focused: boolean;
  seeded: boolean;
  viewerKnown: boolean;
  mode: "all" | "mentions" | "silent";
  mention: boolean;
  unread: number;
  id: number;
  readThrough: number;
}) {
  return (
    input.enabled &&
    input.permission === "granted" &&
    appInBackground(input.hidden, input.focused) &&
    input.seeded &&
    input.viewerKnown &&
    input.mode !== "silent" &&
    (input.mode === "all" || input.mention) &&
    input.unread > 0 &&
    input.id > input.readThrough
  );
}

// No message text, sender, organization, group, or identifier is passed to
// browser/OS notification surfaces (which may appear on a locked screen).
export function showPrivateDesktopAlert(): Notification | null {
  try {
    return new Notification(BRAND.name, {
      body: `New unread activity. Open ${BRAND.name} to view it.`,
    });
  } catch {
    // Mobile browsers and browser policy can disallow document notifications
    // even with permission granted. In-app notifications remain available.
    return null;
  }
}
