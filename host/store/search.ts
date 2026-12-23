/** The words around a search hit. */

const SPACE = /\p{White_Space}+/u;
const EDGES = /^\p{White_Space}+|\p{White_Space}+$/gu;

export const words = (value: string): string[] => value.split(SPACE).filter((word) => word !== "");

export function excerptAround(value: string, approxCharPosition: number, maxChars: number): string {
  const clean = words(value).join(" ");
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  const half = Math.floor(maxChars / 2);
  const start = Math.min(Math.max(approxCharPosition - half, 0), chars.length - maxChars);
  const slice = chars.slice(start, start + maxChars).join("").replace(EDGES, "");
  return `${start > 0 ? "…" : ""}${slice}${start + maxChars < chars.length ? "…" : ""}`;
}

/**
 * The snippet for a conversation whose user and agent messages together hold every one of `wanted` (lower case), or
 * `null` when they do not.
 */
export function snippet(texts: readonly string[], wanted: readonly string[]): string | null {
  const lower = texts.map((value) => value.toLowerCase());
  if (!wanted.every((word) => lower.some((value) => value.includes(word)))) return null;
  // The entry holding the most of the words; among equals, the oldest.
  let best = -1;
  let most = -1;
  for (const [index, value] of lower.entries()) {
    const count = wanted.filter((word) => value.includes(word)).length;
    if (count > most) [best, most] = [index, count];
  }
  if (best < 0) return null;
  const hay = lower[best]!;
  const found = wanted.map((word) => hay.indexOf(word)).filter((at) => at >= 0);
  const first = found.length === 0 ? 0 : Math.min(...found);
  const before = words(hay.slice(0, first)).reduce((sum, word) => sum + Array.from(word).length + 1, 0);
  return excerptAround(texts[best]!, before, 160);
}
