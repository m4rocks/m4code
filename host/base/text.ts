/** Limits on text are counted in UTF-8 bytes, as they are stored and sent, and never cut a character in half. */

const ASCII = /^[\0-\x7f]*$/;

export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** The start of `text` in at most `max` bytes. */
export function firstBytes(text: string, max: number): string {
  if (text.length * 3 <= max || byteLength(text) <= max) return text;
  if (ASCII.test(text)) return text.slice(0, max);
  const bytes = Buffer.from(text, "utf8");
  let end = max;
  // A continuation byte belongs to the character before it.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end);
}

/** The end of `text` in at most `max` bytes. */
export function lastBytes(text: string, max: number): string {
  if (text.length * 3 <= max || byteLength(text) <= max) return text;
  if (ASCII.test(text)) return text.slice(text.length - max);
  const bytes = Buffer.from(text, "utf8");
  let start = bytes.length - max;
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return bytes.toString("utf8", start);
}

/** The first `max` characters, counting an emoji's code points as Unicode does rather than its UTF-16 halves. */
export function firstChars(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = 0;
  for (let taken = 0; taken < max && end < text.length; taken++) end += (text.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
  return text.slice(0, end);
}

/** The last `max` characters, counted as `firstChars` counts them. */
export function lastChars(text: string, max: number): string {
  if (text.length <= max) return text;
  let start = text.length;
  for (let taken = 0; taken < max && start > 0; taken++) start -= (text.codePointAt(start - 2) ?? 0) > 0xffff ? 2 : 1;
  return text.slice(start);
}

export function charCount(text: string): number {
  let total = 0;
  for (let at = 0; at < text.length; total++) at += (text.codePointAt(at) ?? 0) > 0xffff ? 2 : 1;
  return total;
}
