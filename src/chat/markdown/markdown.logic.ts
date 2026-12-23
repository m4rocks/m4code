/**
 * Text handling the conversation does before markdown sees it: keeping the user's own line breaks, and finding the
 * web pages an answer cites. Both are ported from the old app (`render::keep_line_breaks`,
 * `elements::extract_citations`), where they were pure functions with their own tests.
 */

interface Fence {
  marker: string;
  length: number;
  /** What follows the marker: a language on the line that opens a block, nothing on one that closes it. */
  info: string;
}

/** A line that opens or closes a fenced code block, as its marker character and how many of it there are. */
export function fenceMarker(line: string): Fence | null {
  const match = /^\s*(([`~])\2{2,})(.*)$/s.exec(line);
  // Backticks after the opening run make it inline code, which opens nothing.
  if (match === null || (match[2] === "`" && match[3]!.includes("`"))) return null;
  return { marker: match[2]!, length: match[1]!.length, info: match[3]!.trim() };
}

/** Whether `fence` closes `open`: the same marker, at least as many of it, and nothing after it. */
export function closesFence(fence: Fence | null, open: Fence): boolean {
  return fence !== null && fence.info === "" && fence.marker === open.marker && fence.length >= open.length;
}

/**
 * The user's message as markdown that keeps every line break they typed. Markdown joins a single newline into one
 * paragraph, so each line before another ends in a hard break ("two trailing spaces", which — unlike a backslash —
 * leaves nothing behind when the next line starts a list or a fence). Lines inside a fenced block are left alone,
 * and a fence is only closed by a run of the same marker at least as long as the one that opened it.
 */
export function keepLineBreaks(text: string): string {
  const lines = text.split("\n");
  let open: Fence | null = null;
  let out = "";
  lines.forEach((line, index) => {
    const marker = fenceMarker(line);
    const inFence = open !== null || marker !== null;
    if (open === null) open = marker;
    else if (closesFence(marker, open)) open = null;
    out += line;
    const next = lines[index + 1];
    if (next === undefined) return;
    const breaks = !inFence && line.trim() !== "" && next.trim() !== "";
    out += breaks ? "  \n" : "\n";
  });
  return out;
}

const GENERATIVE_UI_LANGUAGES = new Set(["json-render", "spec", "jsonrender"]);

/** Fence languages that `ChatMarkdown` renders with `json-render` instead of a syntax-highlighted code block. */
export function isGenerativeUiLanguage(language: string): boolean {
  return GENERATIVE_UI_LANGUAGES.has(language.trim().toLowerCase());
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
  let open: Fence | null = null;
  let blank = false;
  for (const line of lines) {
    const marker = fenceMarker(line);
    if (open !== null) {
      current.push(line);
      if (closesFence(marker, open)) open = null;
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

/** A message's first line with text in it, for a one-line row. */
export function firstLine(text: string): string {
  return text.trim().split("\n", 1)[0]!.trim();
}

/** `1 file`, `3 files`. */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * The first line of some markdown, for a one-line row: what a single line cannot show (a heading marker, a bullet, the
 * `marks`, a link's address) is stripped rather than printed raw.
 */
function previewLine(text: string, marks: RegExp, max: number): string {
  const cleaned = firstLine(text)
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(marks, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  return cleaned.length > max ? `${cleaned.slice(0, max).trimEnd()}…` : cleaned;
}

/** A thought or a reply beside live work, where a lone `_` or `*` is likelier part of a name than formatting. */
export function thoughtPreview(text: string, max: number): string {
  return previewLine(text, /\*\*|__|`/g, max);
}

/** A collapsed thought's own row. */
export function renderedPreview(text: string): string {
  return previewLine(text, /^>\s?|\*\*|__|\*|_|~~|`/g, 120);
}
