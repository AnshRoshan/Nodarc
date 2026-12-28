export type RenderedHeading = { level: number; text: string; id: string };
export type OutlineEntry = RenderedHeading & { alias: string };

function slug(value: string) {
  return value.toLowerCase().trim()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-") || "section";
}

// Assign aliases to actual rendered headings. The used set also handles
// names that collide with a previously generated duplicate's suffix.
export function buildMarkdownOutline(headings: readonly RenderedHeading[]): OutlineEntry[] {
  const used = new Set<string>();
  const nextSuffix = new Map<string, number>();
  return headings.map(heading => {
    const base = slug(heading.text);
    let alias = base;
    let suffix = nextSuffix.get(base) ?? 2;
    while (used.has(alias)) alias = `${base}-${suffix++}`;
    nextSuffix.set(base, suffix);
    used.add(alias);
    return { ...heading, alias };
  });
}

export function headingFragment(href: string | undefined): string | null {
  if (!href?.startsWith("#")) return null;
  try {
    const fragment = decodeURIComponent(href.slice(1));
    return /^[a-z0-9-]+$/.test(fragment) ? fragment : null;
  } catch {
    return null;
  }
}
