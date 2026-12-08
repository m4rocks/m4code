import type { BundledLanguage } from "shiki/bundle/full";

import type { ThemeMode } from "./useThemeMode";

/**
 * Shiki highlighting for one code block at a time. The highlighter and the grammars are loaded the first time a
 * message actually contains a fence, so a session with no code never pays for them.
 */

const THEMES = { dark: "github-dark", light: "github-light" } as const;

/** Fence names that mean a language we know under another name. */
const ALIASES: Record<string, string> = {
  js: "javascript",
  ts: "typescript",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  yml: "yaml",
  md: "markdown",
  "c#": "csharp",
  "c++": "cpp",
  dockerfile: "docker",
};

const MAX_CACHED_BLOCKS = 200;
const cache = new Map<string, string>();

type Shiki = typeof import("shiki/bundle/full");

let loading: Promise<Shiki> | null = null;

function shiki(): Promise<Shiki> {
  loading ??= import("shiki/bundle/full");
  return loading;
}

async function resolveLanguage(language: string): Promise<BundledLanguage> {
  const { bundledLanguages } = await shiki();
  const lowered = language.trim().toLowerCase();
  const candidate = ALIASES[lowered] ?? lowered;
  return candidate in bundledLanguages ? (candidate as BundledLanguage) : ("text" as BundledLanguage);
}

function remember(key: string, html: string): void {
  if (cache.size >= MAX_CACHED_BLOCKS) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(key, html);
}

export async function highlightCode(
  code: string,
  language: string,
  theme: ThemeMode,
): Promise<string> {
  const lang = await resolveLanguage(language);
  const key = `${theme}\u0000${lang}\u0000${code}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  const [{ getSingletonHighlighter }, { createJavaScriptRegexEngine }] = await Promise.all([
    shiki(),
    import("shiki/engine/javascript"),
  ]);
  // The JavaScript engine needs no wasm binary, so highlighting works in the webview and in tests alike.
  const highlighter = await getSingletonHighlighter({
    themes: [THEMES.dark, THEMES.light],
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });
  if (!highlighter.getLoadedLanguages().includes(lang)) {
    await highlighter.loadLanguage(lang);
  }
  const html = highlighter.codeToHtml(code, { lang, theme: THEMES[theme] });
  remember(key, html);
  return html;
}
