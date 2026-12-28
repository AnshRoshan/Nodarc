import type { Element, ElementContent, Root, RootContent, Text } from "hast";

// Only explicit, standalone references in message text become links. No
// lookup is performed: the reader's own GitHub session decides access.
const TOKEN = /(^|[\s([])((?:repo|pr|issue):[^\s)\]}>"']+)/g;
const REFERENCE =
  /^(repo|pr|issue):([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?)\/([a-z\d_.-]{1,100})(?:#([1-9]\d{0,9}))?$/i;

type GithubReference = {
  kind: "repo" | "pr" | "issue";
  owner: string;
  repository: string;
  number?: string;
};
export type GithubReferenceContext = {
  title: string;
  href: string;
  actions: { label: string; href: string }[];
};

function parseToken(token: string): GithubReference | null {
  const ref = REFERENCE.exec(token);
  if (!ref) return null;
  const [, rawKind, owner, repository, number] = ref;
  if (owner.includes("--") || repository === "." || repository === "..")
    return null;
  const kind = rawKind.toLowerCase() as GithubReference["kind"];
  if (kind === "repo" ? number != null : number == null) return null;
  return { kind, owner, repository, number };
}

function githubHref(ref: GithubReference) {
  const repo = `https://github.com/${ref.owner}/${ref.repository}`;
  if (ref.kind === "pr") return `${repo}/pull/${ref.number}`;
  if (ref.kind === "issue") return `${repo}/issues/${ref.number}`;
  return repo;
}

/** Local shortcuts only: re-validate the exact generated href before
 * constructing GitHub page URLs. Never accept arbitrary links, URL queries,
 * fragments, or encoded path segments as a repository reference. */
export function githubReferenceContext(
  href: string,
): GithubReferenceContext | null {
  const m =
    /^https:\/\/github\.com\/([^/]+)\/([^/]+)(?:\/(pull|issues)\/([1-9]\d{0,9}))?$/.exec(
      href,
    );
  if (!m) return null;
  const [, owner, repo, path, number] = m;
  const kind = path === "pull" ? "pr" : path === "issues" ? "issue" : "repo";
  const ref = parseToken(
    `${kind}:${owner}/${repo}${number ? `#${number}` : ""}`,
  );
  if (!ref || githubHref(ref) !== href) return null;
  const base = `https://github.com/${ref.owner}/${ref.repository}`;
  const title = `${ref.owner}/${ref.repository}${ref.number ? ` #${ref.number}` : ""}`;
  if (ref.kind === "pr")
    return {
      title,
      href,
      actions: [
        { label: "Pull request conversation", href },
        { label: "Files changed", href: `${href}/files` },
        { label: "Commits", href: `${href}/commits` },
        { label: "Checks", href: `${href}/checks` },
      ],
    };
  if (ref.kind === "issue")
    return {
      title,
      href,
      actions: [
        { label: "Issue discussion", href },
        { label: "All repository issues", href: `${base}/issues` },
        { label: "Repository", href: base },
      ],
    };
  return {
    title,
    href,
    actions: [
      { label: "Repository", href: base },
      { label: "Issues", href: `${base}/issues` },
      { label: "Pull requests", href: `${base}/pulls` },
      { label: "Actions", href: `${base}/actions` },
    ],
  };
}

function splitText(node: Text): (Text | Element)[] {
  const parts: (Text | Element)[] = [];
  let cursor = 0;
  for (const match of Array.from(node.value.matchAll(TOKEN))) {
    // Leave sentence punctuation outside the link; reject a partial match of
    // e.g. a longer path, query, fragment, or an invalid pull request number.
    const token = match[2].replace(/[.,;:!?]+$/, "");
    const ref = parseToken(token);
    if (!ref) continue;
    const start = match.index! + match[1].length;
    if (cursor < start)
      parts.push({ type: "text", value: node.value.slice(cursor, start) });
    const href = githubHref(ref);
    parts.push({
      type: "element",
      tagName: "a",
      properties: { href, dataCortexReference: true },
      children: [{ type: "text", value: token }],
    });
    cursor = start + token.length;
  }
  if (!parts.length) return [node];
  if (cursor < node.value.length)
    parts.push({ type: "text", value: node.value.slice(cursor) });
  return parts;
}

/** Rehype plugin for chat only; never alter an existing link, code, or pre. */
export function chatRepositoryReferences() {
  function rewrite(node: RootContent): RootContent[] {
    if (node.type === "text") return splitText(node);
    if (
      node.type === "element" &&
      !["a", "code", "pre"].includes(node.tagName)
    ) {
      // Elements cannot contain doctypes; rewrite only substitutes text/links.
      node.children = node.children.flatMap(rewrite) as ElementContent[];
    }
    return [node];
  }
  return (tree: Root) => {
    tree.children = tree.children.flatMap(rewrite);
  };
}
