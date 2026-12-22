import { bundledLanguages, getSingletonHighlighter, type BundledLanguage } from "shiki/bundle/full";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

import type { HighlightAnswer, HighlightRequest } from "./highlight";

/** Shiki, on a thread of its own: a grammar takes longer to load and run than a tap may wait (`highlight.ts`). */

const THEMES = { dark: "github-dark", light: "github-light" } as const;

// The JavaScript engine needs no wasm binary, so highlighting works in every webview.
const engine = createJavaScriptRegexEngine({ forgiving: true });

async function render({ code, language, theme }: HighlightRequest): Promise<string> {
  const lang = language in bundledLanguages ? (language as BundledLanguage) : ("text" as BundledLanguage);
  const highlighter = await getSingletonHighlighter({ themes: [THEMES.dark, THEMES.light], engine });
  if (!highlighter.getLoadedLanguages().includes(lang)) await highlighter.loadLanguage(lang);
  return highlighter.codeToHtml(code, { lang, theme: THEMES[theme] });
}

self.onmessage = (event: MessageEvent<HighlightRequest>) => {
  const answer = (message: HighlightAnswer) => self.postMessage(message);
  render(event.data).then(
    (html) => answer({ html }),
    (error: unknown) => answer({ error: String(error) }),
  );
};
