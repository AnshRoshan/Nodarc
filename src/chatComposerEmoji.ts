// Textarea selection offsets are UTF-16 code-unit indices. Do not cut a
// valid surrogate pair in half, even if an unusual selection was supplied.
function splitsPair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  const left = text.charCodeAt(offset - 1), right = text.charCodeAt(offset);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

export function insertComposerEmoji(value: string, start: number, end: number, emoji: string) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 ||
      start > end || end > value.length || splitsPair(value, start) || splitsPair(value, end)) {
    return null;
  }
  return { value: value.slice(0, start) + emoji + value.slice(end), caret: start + emoji.length };
}
