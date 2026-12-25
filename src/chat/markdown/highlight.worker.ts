import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import { bundledLanguages, type BundledLanguage } from "shiki/langs";
import githubDark from "shiki/dist/themes/github-dark.mjs";
import githubLight from "shiki/dist/themes/github-light.mjs";

import type { HighlightAnswer, HighlightRequest } from "./highlight";

/** Shiki, on a thread of its own: a grammar takes longer to load and run than a tap may wait (`highlight.ts`). */

const THEMES = { dark: "github-dark", light: "github-light" } as const;

// Use shiki/core with the JS regex engine and only our two themes so the worker never bundles Oniguruma WASM
// or unused themes, while still loading any language grammar dynamically on demand.
const engine = createJavaScriptRegexEngine({ forgiving: true });
let highlighterPromise: Promise<HighlighterCore> | null = null;
const getHighlighter = () =>
  (highlighterPromise ??= createHighlighterCore({
    themes: [githubDark, githubLight],
    langs: [],
    engine,
  }));

async function render({ code, language, theme }: HighlightRequest): Promise<string> {
  const highlighter = await getHighlighter();
  const isBundled = Object.hasOwn(bundledLanguages, language);
  const lang = isBundled ? (language as BundledLanguage) : "text";
  if (isBundled && !highlighter.getLoadedLanguages().includes(lang)) {
    const loader = bundledLanguages[lang as BundledLanguage];
    await highlighter.loadLanguage(await loader());
  }
  return highlighter.codeToHtml(code, { lang, theme: THEMES[theme] });
}

self.onmessage = (event: MessageEvent<HighlightRequest>) => {
  const answer = (message: HighlightAnswer) => self.postMessage(message);
  render(event.data).then(
    (html) => answer({ html }),
    (error: unknown) => answer({ error: String(error) }),
  );
};
