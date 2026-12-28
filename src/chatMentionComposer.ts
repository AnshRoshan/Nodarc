// Text mentions never grant access. Only suggest members already supplied by the
// workspace; in a direct message the only possible addressee is the peer.
export type MentionMember = { id: number; email: string; name: string };
export type MentionQuery = {
  query: string;
  start: number;
  end: number;
  caret: number;
};

const before = new RegExp("(?:^|\\s)@([\\p{L}\\p{M}\\p{N}._-]*)$", "u");
const after = new RegExp("^[\\p{L}\\p{M}\\p{N}._-]*", "u");

export function mentionAt(
  text: string,
  start: number,
  end: number,
): MentionQuery | null {
  if (start !== end || start < 0 || start > text.length) return null;
  const match = before.exec(text.slice(0, start));
  if (!match) return null;
  const suffix = after.exec(text.slice(start))![0];
  return {
    query: match[1].toLowerCase(),
    start: start - match[1].length - 1,
    end: start + suffix.length,
    caret: start,
  };
}

function aliases(m: MentionMember): string[] {
  const local = m.email.split("@")[0].trim();
  // Some imported profiles put the email address in both fields. Never use
  // an address or a broadcast keyword as the inserted person mention.
  return Array.from(new Set([m.name.trim(), local])).filter(
    (s) =>
      s &&
      !s.includes("@") &&
      !/[\r\n\t]/.test(s) &&
      !/^(everyone|here|channel)\b/i.test(s),
  );
}

export function mentionChoices(
  members: MentionMember[],
  viewer: string,
  peer: number | null,
  query: string,
) {
  const visible = members.filter(
    (m) => peer === null || m.id === peer || m.email === viewer,
  );
  const known = visible.map((member) => ({ member, labels: aliases(member) }));
  const owners = new Map<string, number>();
  for (const { labels } of known) {
    for (const key of Array.from(new Set(labels.map((s) => s.toLowerCase())))) {
      owners.set(key, (owners.get(key) ?? 0) + 1);
    }
  }
  return known
    .flatMap(({ member, labels }) => {
      if (
        member.email === viewer ||
        !labels.some((s) => s.toLowerCase().includes(query))
      )
        return [];
      // Two people may share a display name. Use a unique existing alias;
      // with no such label the current plain-text format cannot distinguish them.
      const label = labels.find((s) => owners.get(s.toLowerCase()) === 1);
      return label
        ? [{ id: member.id, label, handle: labels[labels.length - 1] }]
        : [];
    })
    .slice(0, 6);
}

export function replaceMention(
  text: string,
  match: MentionQuery,
  label: string,
) {
  const left = text.slice(0, match.start) + "@" + label;
  const right = text.slice(match.end);
  // Keep punctuation and existing whitespace; put the caret after the
  // mention (not at the end of a sentence being edited).
  const addSpace = !right || !/^[\s,.;:!?)}\]]/.test(right);
  const value = left + (addSpace ? " " : "") + right;
  const caret = left.length + (addSpace || right.startsWith(" ") ? 1 : 0);
  return { value, caret };
}
