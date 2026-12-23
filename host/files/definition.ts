/** A line scan for definitions, not a parser: fast, and good enough to name a symbol. */

/** The biggest file the symbol scan reads; past it a file is generated or data, not code someone names. */
export const SYMBOL_FILE_LIMIT = 512 * 1024;

/** Words that may stand before a definition's keyword: `pub async fn`, `export default class`, `public static`. */
const MODIFIERS = new Set([
  "pub", "pub(crate)", "pub(super)", "export", "default", "async", "unsafe", "extern", "static", "abstract",
  "public", "private", "protected", "internal", "final", "sealed", "open", "override", "declare",
]);

/** Keywords that start a definition, across the languages a project usually holds. */
const DEFINERS = new Set([
  "fn", "function", "class", "struct", "enum", "trait", "interface", "type", "mod", "def", "const", "func",
  "impl", "union", "record", "object", "module", "namespace",
]);

const escaped = (words: Iterable<string>) => Array.from(words, (word) => word.replace(/[()]/g, "\\$&")).join("|");
const SPACE = "\\p{White_Space}";

/** One anchored match, which gives up on most lines at their first word. */
const DEFINITION = new RegExp(
  `^${SPACE}*(?:(?:${escaped(MODIFIERS)})${SPACE}+)*(${escaped(DEFINERS)})${SPACE}+([\\p{Alphabetic}\\p{N}_$]+)`,
  "u",
);

/** The keyword and name a line defines, if it starts with a definition: `pub async fn run(` gives `fn` and `run`. */
export function definition(line: string): { readonly kind: string; readonly name: string } | null {
  const found = DEFINITION.exec(line);
  if (!found) return null;
  const [, kind, name] = found as unknown as [string, string, string];
  return /^[0-9]/.test(name) ? null : { kind, name };
}

/** `path` under `root`, with `/` separators: what a client shows and sends back. */
export function relativeTo(path: string, root: string): string {
  const inside = path.startsWith(root) ? path.slice(root.length).replace(/^[/\\]+/, "") : path;
  return inside.replaceAll("\\", "/");
}
