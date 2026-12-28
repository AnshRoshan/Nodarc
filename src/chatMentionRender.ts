import type { Element, ElementContent, Root, RootContent, Text } from "hast";

type MemberLabel = { email: string; name?: string | null };

// A display hint only: the original text, server notifications, and access
// decisions never depend on this plugin.
export function makeChatMentionPlugin(
  roster: readonly MemberLabel[],
  viewerEmail: string,
  viewerName?: string | null,
) {
  const owners = new Map<string, Set<string>>();
  for (const { email, name } of [...roster, { email: viewerEmail, name: viewerName }]) {
    for (const value of [name, email.split("@")[0]]) {
      const alias = value?.trim().toLowerCase();
      if (!alias || /[@\r\n\t]/.test(alias) || /^(everyone|here|channel)\b/i.test(alias)) continue;
      const seen = owners.get(alias) ?? new Set<string>();
      seen.add(email);
      owners.set(alias, seen);
    }
  }
  if (!owners.size) return null;
  const aliases = Array.from(owners.keys()).sort((a, b) => b.length - a.length);
  const alternatives = aliases.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  // Require the start of a word, not the middle of an email address. Do not
  // shorten dotted/hyphenated identifiers; a final sentence period is fine.
  const word = "\\p{L}\\p{M}\\p{N}_";
  const matcher = new RegExp(
    "(^|[\\s([{<‘“'\"，,;:!?])@(" + alternatives +
      ")(?![" + word + "@-]|\\.[" + word + "])", "giu",
  );

  function split(node: Text): (Text | Element)[] {
    const parts: (Text | Element)[] = [];
    let cursor = 0;
    for (const match of Array.from(node.value.matchAll(matcher))) {
      const start = match.index! + match[1].length;
      const end = start + 1 + match[2].length;
      const ids = owners.get(match[2].toLowerCase());
      if (!ids) continue;
      if (cursor < start) parts.push({ type: "text", value: node.value.slice(cursor, start) });
      parts.push({
        type: "element",
        tagName: "span",
        properties: { className: ids.size === 1 && ids.has(viewerEmail)
          ? ["mention", "mention-me"] : ["mention"] },
        children: [{ type: "text", value: node.value.slice(start, end) }],
      });
      cursor = end;
    }
    if (!parts.length) return [node];
    if (cursor < node.value.length) parts.push({ type: "text", value: node.value.slice(cursor) });
    return parts;
  }

  function rewrite(node: RootContent): RootContent[] {
    if (node.type === "text") return split(node);
    if (node.type === "element" && !["a", "code", "pre"].includes(node.tagName))
      node.children = node.children.flatMap(rewrite) as ElementContent[];
    return [node];
  }
  return () => (tree: Root) => { tree.children = tree.children.flatMap(rewrite); };
}
