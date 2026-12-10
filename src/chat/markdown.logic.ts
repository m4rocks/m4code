/**
 * Text handling the conversation does before markdown sees it: keeping the user's own line breaks, and finding the
 * web pages an answer cites. Both are ported from the old app (`render::keep_line_breaks`,
 * `elements::extract_citations`), where they were pure functions with their own tests.
 */

/** A line that opens or closes a fenced code block, as its marker character and how many of it there are. */
function fenceMarker(line: string): { marker: string; length: number } | null {
  const trimmed = line.trimStart();
  const marker = trimmed[0];
  if (marker !== "`" && marker !== "~") return null;
  let length = 0;
  while (trimmed[length] === marker) length += 1;
  return length >= 3 ? { marker, length } : null;
}

/**
 * The user's message as markdown that keeps every line break they typed. Markdown joins a single newline into one
 * paragraph, so each line before another ends in a hard break ("two trailing spaces", which — unlike a backslash —
 * leaves nothing behind when the next line starts a list or a fence). Lines inside a fenced block are left alone,
 * and a fence is only closed by a run of the same marker at least as long as the one that opened it.
 */
export function keepLineBreaks(text: string): string {
  const lines = text.split("\n");
  let open: { marker: string; length: number } | null = null;
  let out = "";
  lines.forEach((line, index) => {
    const marker = fenceMarker(line);
    let fence = false;
    if (marker !== null) {
      if (open === null) {
        open = marker;
        fence = true;
      } else if (marker.marker === open.marker && marker.length >= open.length) {
        open = null;
        fence = true;
      }
    }
    const inFence = open !== null;
    out += line;
    const next = lines[index + 1];
    if (next === undefined) return;
    const breaks = !inFence && !fence && line.trim() !== "" && next.trim() !== "";
    out += breaks ? "  \n" : "\n";
  });
  return out;
}

/** A list item's first line: a bullet or a number, then a space. */
const LIST_ITEM = /^([-*+]|\d{1,9}[.)])(\s|$)/;
/** A link reference definition or a footnote: either resolves across the whole document. */
const DEFINITION = /^ {0,3}\[[^\]]+\]:/m;

/**
 * A message as its top-level blocks, so a streaming reply re-parses only the block still growing, while every block
 * before it keeps its rendered tree. Joined back with blank lines, the blocks are the message.
 *
 * A block ends at a blank line outside a fence, unless what follows the blank line could still belong to it: an
 * indented line (a list item's next paragraph, or indented code), or another list item (a loose list stays one list).
 * A message with reference definitions or footnotes is one block, because those resolve across the whole text.
 */
export function markdownBlocks(text: string): string[] {
  if (DEFINITION.test(text)) return [text];
  const lines = text.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let open: { marker: string; length: number } | null = null;
  let blank = false;
  for (const line of lines) {
    const marker = fenceMarker(line);
    if (open !== null) {
      current.push(line);
      if (marker !== null && marker.marker === open.marker && marker.length >= open.length) open = null;
      continue;
    }
    if (line.trim() === "") {
      blank = true;
      current.push(line);
      continue;
    }
    if (blank && current.some((l) => l.trim() !== "") && !/^\s/.test(line) && !LIST_ITEM.test(line)) {
      // Leave the blank lines with the block they close, so joining the blocks gives back the text.
      blocks.push(current.join("\n"));
      current = [];
    }
    blank = false;
    if (marker !== null) open = marker;
    current.push(line);
  }
  if (current.length > 0) blocks.push(current.join("\n"));
  return blocks;
}

/** A web page an answer links to, as the citation row shows it. */
export interface Citation {
  url: string;
  hostname: string;
}

/** The markdown that is prose rather than code: fenced blocks and `inline spans` removed. */
function proseOf(markdown: string): string {
  const kept: string[] = [];
  let inFence = false;
  let fence = "";
  for (const line of markdown.split("\n")) {
    const marker = fenceMarker(line);
    if (marker !== null) {
      if (!inFence) {
        inFence = true;
        fence = marker.marker;
      } else if (marker.marker === fence) {
        inFence = false;
      }
      kept.push(" ");
      continue;
    }
    kept.push(inFence ? " " : line.replace(/`[^`\n]*`/g, " "));
  }
  return kept.join("\n");
}

/** The host a reader recognises, without the `www.` every second site insists on. */
export function citationHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/**
 * The http(s) pages an answer links to, in the order they first appear and without repeats. Links inside code are
 * not citations, and a trailing punctuation mark belongs to the sentence, not the address.
 */
export function extractCitations(markdown: string): Citation[] {
  const seen = new Set<string>();
  const out: Citation[] = [];
  const pattern = /https?:\/\/[^\s<>()[\]"'`]+/g;
  for (const match of proseOf(markdown).matchAll(pattern)) {
    const url = match[0].replace(/[.,;:!?]+$/, "");
    if (url.length === 0 || seen.has(url)) continue;
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      continue;
    }
    if (host.length === 0) continue;
    // `www.example.com/a` and `example.com/a` are one page; the reader sees one chip.
    const key = url.replace(/^(https?:\/\/)www\./, "$1");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url, hostname: host.replace(/^www\./, "") });
  }
  return out;
}

/** A message's first line with text in it, for a one-line row. */
export function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .find((line) => line.trim() !== "")
      ?.trim() ?? ""
  );
}

/**
 * The first line of a *rendered* thought, for the preview a collapsed row shows: markdown that a single line cannot
 * show — a fence, a heading marker, bold, a link — is stripped rather than printed raw.
 */
export function renderedPreview(text: string, max = 120): string {
  const line = firstLine(text);
  if (line.length === 0) return "";
  const cleaned = line
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^>\s?/, "")
    .replace(/\*\*|__|\*|_|~~|`/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  return cleaned.length > max ? `${cleaned.slice(0, max).trimEnd()}…` : cleaned;
}
