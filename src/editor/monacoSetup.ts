import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import CssWorker from "monaco-editor/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker?worker";
import CoreWorker from "monaco-editor/editor/editor.worker?worker";

import { EDITOR_FONT, rgbaToHex } from "./editor.logic";

/**
 * Monaco, from the installed package rather than the CDN.
 *
 * `@monaco-editor/react` loads Monaco from jsdelivr unless it is handed an instance, which a desktop app cannot
 * do; `loader.config` pins it to the bundled one. The workers are Vite `?worker` imports, so the language
 * services (JSON, CSS, HTML, TypeScript) run beside the app and the build ships them.
 */

export type ThemeMode = "dark" | "light";

const WORKERS: Record<string, typeof CoreWorker> = {
  json: JsonWorker,
  css: CssWorker,
  scss: CssWorker,
  less: CssWorker,
  html: HtmlWorker,
  handlebars: HtmlWorker,
  razor: HtmlWorker,
  typescript: TsWorker,
  javascript: TsWorker,
};

export const monacoEnvironment: monaco.Environment = {
  getWorker(_workerId: string, label: string) {
    const Worker = WORKERS[label] ?? CoreWorker;
    return new Worker();
  },
};

(globalThis as { MonacoEnvironment?: monaco.Environment }).MonacoEnvironment = monacoEnvironment;

loader.config({ monaco });

// The TypeScript worker sees one open file, never the project's `node_modules` or `tsconfig`, so its semantic checks
// flag every import as missing. Syntax errors stay; JSX parses (the model's `.tsx` / `.jsx` name enables it).
for (const defaults of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
  defaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
  defaults.setCompilerOptions({
    ...defaults.getCompilerOptions(),
    jsx: monaco.typescript.JsxEmit.Preserve,
    allowJs: true,
    allowNonTsExtensions: true,
    target: monaco.typescript.ScriptTarget.ESNext,
  });
}

/** The model URI for a host path: the real file name, so the language services know `.tsx` from `.ts`. */
export function modelPath(path: string): string {
  return monaco.Uri.file(path.replace(/\\/g, "/")).toString();
}

export const EDITOR_OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions = {
  fontFamily: EDITOR_FONT,
  fontSize: 13,
  lineHeight: 20,
  fontLigatures: false,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  renderLineHighlight: "line",
  smoothScrolling: true,
  cursorBlinking: "smooth",
  padding: { top: 10, bottom: 10 },
  automaticLayout: true,
  stickyScroll: { enabled: false },
  guides: { indentation: true, bracketPairs: false },
  scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
  overviewRulerLanes: 0,
  renderWhitespace: "selection",
  unicodeHighlight: { ambiguousCharacters: false },
  fixedOverflowWidgets: true,
};

const THEMES: Record<ThemeMode, string> = { dark: "m4code-dark", light: "m4code-light" };

/**
 * The Monaco color slots that are not syntax: background, lines, widgets. They come from the app's own tokens so the
 * editor sits in the window in both themes; syntax comes from the base theme this inherits. A token the page does
 * not define is left out, and the base theme's color stands.
 */
const CHROME: ReadonlyArray<readonly [string, string]> = [
  ["editor.background", "--background"],
  ["editor.foreground", "--foreground"],
  ["editorCursor.foreground", "--foreground"],
  ["editor.lineHighlightBackground", "--row-hover"],
  ["editor.selectionBackground", "--selection"],
  ["editor.inactiveSelectionBackground", "--row-active"],
  ["editorLineNumber.foreground", "--subtle-foreground"],
  ["editorLineNumber.activeForeground", "--muted-foreground"],
  ["editorGutter.background", "--background"],
  ["editorIndentGuide.background1", "--border"],
  ["editorIndentGuide.activeBackground1", "--selection"],
  ["editorWidget.background", "--popover"],
  ["editorWidget.border", "--border"],
  ["editorSuggestWidget.background", "--popover"],
  ["editorSuggestWidget.selectedBackground", "--row-active"],
  ["editorHoverWidget.background", "--popover"],
  ["editorBracketMatch.background", "--row-active"],
  ["focusBorder", "--ring"],
  ["menu.background", "--popover"],
  ["menu.border", "--border"],
  ["input.background", "--inset"],
];

const defined = new Set<ThemeMode>();

/**
 * Any colour the page can draw, as hex. The theme's tokens are `oklch(…)` and the like, which Monaco rejects (a theme
 * holding one throws as the editor applies it), so a 1×1 canvas paints each and reads the pixel back.
 */
function toHex(value: string, paint: CanvasRenderingContext2D | null): string | null {
  if (paint === null) return null;
  paint.clearRect(0, 0, 1, 1);
  paint.fillStyle = "#00000000";
  paint.fillStyle = value;
  paint.fillRect(0, 0, 1, 1);
  const [red, green, blue, alpha] = paint.getImageData(0, 0, 1, 1).data;
  return rgbaToHex(red, green, blue, alpha);
}

function chromeColors(): Record<string, string> {
  const style = getComputedStyle(document.documentElement);
  const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const colors: Record<string, string> = {};
  for (const [slot, token] of CHROME) {
    const value = style.getPropertyValue(token).trim();
    const hex = value ? toHex(value, paint) : null;
    if (hex) colors[slot] = hex;
  }
  return colors;
}

/** Registers (once per mode) and returns the Monaco theme name for the app's theme. */
export function monacoTheme(mode: ThemeMode): string {
  const name = THEMES[mode];
  if (!defined.has(mode)) {
    defined.add(mode);
    monaco.editor.defineTheme(name, {
      base: mode === "dark" ? "vs-dark" : "vs",
      inherit: true,
      rules: [],
      colors: chromeColors(),
    });
  }
  return name;
}
