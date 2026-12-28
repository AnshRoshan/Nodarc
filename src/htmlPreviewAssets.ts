// Bound the work needed by a live preview independently of workspace size.
export const MAX_PREVIEW_STYLESHEETS = 8;

export function localStylesheetHref(value: string | null): string | null {
  if (value === null) return null;
  const href = value.trim();
  return /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href) ? null : href;
}

function isCssReference(href: string): boolean {
  if (href.length > 2048) return false;
  try {
    const path = decodeURIComponent(href.split(/[?#]/, 1)[0]);
    return /\.css$/i.test(path);
  } catch {
    return false;
  }
}

/** Take the first bounded set in source order, then canonicalize the set
 * so editing unrelated HTML or reordering the same CSS does not refetch it. */
export function requestedStylesheets(hrefs: readonly string[]): string[] {
  const selected = new Set<string>();
  for (const href of hrefs) {
    if (!isCssReference(href)) continue;
    selected.add(href);
    if (selected.size === MAX_PREVIEW_STYLESHEETS) break;
  }
  return Array.from(selected).sort();
}

/** Styles are serialized into srcDoc. A CSS string can contain literal
 * </style>, which must not terminate the surrounding HTML raw-text element. */
export function inlineCssText(css: string): string {
  return css.replace(/<\/style/gi, match => "\\3c " + match.slice(1));
}
