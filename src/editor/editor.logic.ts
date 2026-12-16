import type { EditorTab } from "./editorStore";

/**
 * The editor pane's decisions, without React or Monaco: what a tab is called, which language a path speaks,
 * which theme a `data-theme` attribute resolves to, and how a host file answer becomes something to show.
 */

/** Files above this size open as a notice instead of in the editor; Monaco would choke and the user would not read it. */
export const MAX_EDITABLE_BYTES = 2 * 1024 * 1024;

/** JetBrains Mono is the app's monospace face; the fallbacks cover the moment before the webfont settles. */
export const EDITOR_FONT = '"JetBrains Mono Variable", ui-monospace, SFMono-Regular, monospace';

const LANGUAGES: Record<string, string> = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  json: "json",
  jsonc: "json",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  vue: "html",
  svelte: "html",
  md: "markdown",
  markdown: "markdown",
  mdx: "mdx",
  py: "python",
  pyi: "python",
  rs: "rust",
  go: "go",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  cs: "csharp",
  rb: "ruby",
  php: "php",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  ps1: "powershell",
  bat: "bat",
  cmd: "bat",
  sql: "sql",
  yml: "yaml",
  yaml: "yaml",
  xml: "xml",
  svg: "xml",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  swift: "swift",
  lua: "lua",
  dart: "dart",
  ex: "elixir",
  exs: "elixir",
  clj: "clojure",
  cljs: "clojure",
  scala: "scala",
  r: "r",
  pl: "perl",
  proto: "protobuf",
  graphql: "graphql",
  gql: "graphql",
  vb: "vb",
};

/** File names without an extension that still have a language. */
const NAMES: Record<string, string> = {
  dockerfile: "dockerfile",
  ".gitignore": "plaintext",
  ".env": "ini",
  justfile: "plaintext",
};

/** The last segment of a path, for tab titles and file headers. Understands both separators. */
export function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** Everything before the last segment, or `null` when the path has no directory part. */
export function dirname(path: string): string | null {
  const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return at <= 0 ? null : path.slice(0, at);
}

/** The Monaco language id for a path, or `plaintext` when nothing matches. */
export function languageForPath(path: string): string {
  const name = basename(path).toLowerCase();
  const named = NAMES[name];
  if (named) return named;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "plaintext";
  return LANGUAGES[name.slice(dot + 1)] ?? "plaintext";
}

/** A stable identity per tab, so reopening what is already open focuses it instead of adding a second tab. */
export function tabKey(tab: EditorTab): string {
  switch (tab.kind) {
    case "file":
      // The tree hands out the host's `C:\…\a.ts`, quick open and chat links `C:\…/a.ts`: one file, one tab.
      return `file:${tab.hostId ?? ""}:${normalizePath(tab.path)}`;
    case "diff":
      return `diff:${tab.cwd}:${tab.path ?? ""}:${tab.staged ? "staged" : "worktree"}`;
    case "checkpoint":
      return `checkpoint:${tab.threadId}:${tab.ordinal}`;
  }
}

/** What the tab bar writes on a tab: a file name, the file a diff is about, or the turn a checkpoint belongs to. */
export function tabTitle(tab: EditorTab): string {
  switch (tab.kind) {
    case "file":
      return basename(tab.path);
    case "diff":
      return tab.path ? basename(tab.path) : "Changes";
    case "checkpoint":
      return `Checkpoint ${tab.ordinal}`;
  }
}

/** The second line under a tab title, when it adds something: the folder a diff was taken in, say. */
export function tabSubtitle(tab: EditorTab): string | null {
  switch (tab.kind) {
    case "file":
      return null;
    case "diff":
      return `${tab.staged ? "Staged in " : "Changes in "}${basename(tab.cwd)}`;
    case "checkpoint":
      return "Changes in this turn";
  }
}

/** `data-theme` is `dark`, `light` or anything else meaning "follow the system". */
export function resolveThemeMode(theme: string | undefined, prefersDark: boolean): "dark" | "light" {
  if (theme === "dark") return "dark";
  if (theme === "light") return "light";
  return prefersDark ? "dark" : "light";
}

/** Appends a host-relative path to a root, without doubling the separator. */
export function joinPath(root: string, relative: string): string {
  if (relative === "") return root;
  const trimmed = root.replace(/[\\/]+$/, "");
  return `${trimmed}/${relative.replace(/^[\\/]+/, "")}`;
}

/** Whether a path is rooted rather than relative to the folder the host watched. */
export function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(path);
}

/** A `filesChanged` path made absolute: the host sends paths relative to the folder it watched. */
export function resolvePath(root: string, path: string): string {
  return isAbsolutePath(path) ? path : joinPath(root, path);
}

/** `path` as it reads from `root`, the way the composer's references name files; a path outside `root` stays whole. */
export function relativePath(root: string, path: string): string {
  const base = normalizePath(root);
  const full = path.replace(/\\/g, "/");
  return full.startsWith(`${base}/`) ? full.slice(base.length + 1) : path;
}

/** Two paths naming the same file. The host may report either separator. */
export function isSamePath(left: string, right: string): boolean {
  return normalizePath(left) === normalizePath(right);
}

export function normalizePath(path: string): string {
  // Windows drive letters come either way (`C:` from the host, `c:` from a `file:` URI); case means nothing there.
  return path.replace(/\\/g, "/").replace(/\/+$/, "").replace(/^([a-z]):/, (drive) => drive.toUpperCase());
}

/** Formats available from the host's /files/image endpoint. */
export function isImagePath(path: string): boolean {
  return /\.(?:png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i.test(path);
}

/** A readable size for the notices about files the editor will not open. */
export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export type FileProblem = "binary" | "tooLarge" | "unreadable";

/** Why a host file answer cannot go into the editor, or `null` when it can. */
export function fileProblem(file: { text: string | null; binary: boolean; size: number }): FileProblem | null {
  if (file.binary) return "binary";
  if (file.size > MAX_EDITABLE_BYTES) return "tooLarge";
  if (file.text === null) return "unreadable";
  return null;
}

/** The sentence shown in place of the editor for a file that cannot open. */
export function fileProblemMessage(problem: FileProblem, size: number): string {
  switch (problem) {
    case "binary":
      return "This file is binary, so there is nothing to edit here.";
    case "tooLarge":
      return `This file is ${formatBytes(size)}, too large to open in the editor.`;
    case "unreadable":
      return "This file could not be read.";
  }
}

/** `#rrggbb`, or `#rrggbbaa` when the colour is not opaque: the only forms Monaco's theme parser takes. */
export function rgbaToHex(red: number, green: number, blue: number, alpha: number): string {
  const byte = (value: number) => Math.round(value).toString(16).padStart(2, "0");
  return `#${byte(red)}${byte(green)}${byte(blue)}${alpha >= 255 ? "" : byte(alpha)}`;
}

/**
 * Gives every capability in an `initialize` answer a selector for the server's own languages. Without one, Monaco's
 * client registers it for every language, and a Rust file would ask the TypeScript server for its hovers too.
 */
export function scopeCapabilities(capabilities: Record<string, unknown>, languages: readonly string[]): void {
  const documentSelector = languages.map((language) => ({ language }));
  for (const [key, value] of Object.entries(capabilities)) {
    if (!key.endsWith("Provider") || value === false || value === undefined || value === null) continue;
    capabilities[key] = typeof value === "object" ? { ...value, documentSelector } : { documentSelector };
  }
}

/** LSP's "request cancelled", "content modified" and "server cancelled": the answer is stale, not wrong. */
const STALE_ANSWER_CODES = new Set([-32800, -32801, -32802]);

/**
 * Whether a server's error answer only means "not now": the file changed while it worked, it cancelled the request,
 * or (rust-analyzer while it loads the workspace or catches up with an edit) it does not know the file or position
 * yet. Monaco's client throws every error answer as an unhandled rejection, where VS Code's stays quiet, so these
 * become empty answers. Pull diagnostics keep theirs: an empty answer is no diagnostic report, and the client asks again.
 */
export function isTransientLspError(method: string, error: { code: unknown; message?: unknown }): boolean {
  if (method === "textDocument/diagnostic") return false;
  if (typeof error.code === "number" && STALE_ANSWER_CODES.has(error.code)) return true;
  const message = typeof error.message === "string" ? error.message : "";
  return message.startsWith("file not found") || message.startsWith("Invalid offset");
}
