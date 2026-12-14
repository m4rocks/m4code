import type { ITheme } from "@xterm/xterm";

/**
 * The terminal's palette, read from the app's theme tokens so a terminal follows dark and light with the rest of
 * the window instead of carrying a second set of colors. The pane hands in `getComputedStyle`'s reader.
 */

export type TokenReader = (name: string) => string;

/** Dark, the app's own theme: what a token falls back to when it is missing altogether. */
const FALLBACK: ITheme = {
  background: "#121212",
  foreground: "#f0f0f0",
  cursor: "#ffffff",
  cursorAccent: "#121212",
  selectionBackground: "#383838",
  black: "#3b3b3b",
  red: "#e06c75",
  green: "#98c379",
  yellow: "#e5c07b",
  blue: "#61afef",
  magenta: "#c678dd",
  cyan: "#56b6c2",
  white: "#c8ccd4",
  brightBlack: "#5c6370",
  brightRed: "#ff7b86",
  brightGreen: "#a9d98a",
  brightYellow: "#f0d08c",
  brightBlue: "#74bdff",
  brightMagenta: "#d68aee",
  brightCyan: "#67c7d4",
  brightWhite: "#ffffff",
};

const ANSI_TOKENS = [
  ["black", "--ansi-0"],
  ["red", "--ansi-1"],
  ["green", "--ansi-2"],
  ["yellow", "--ansi-3"],
  ["blue", "--ansi-4"],
  ["magenta", "--ansi-5"],
  ["cyan", "--ansi-6"],
  ["white", "--ansi-7"],
  ["brightBlack", "--ansi-8"],
  ["brightRed", "--ansi-9"],
  ["brightGreen", "--ansi-10"],
  ["brightYellow", "--ansi-11"],
  ["brightBlue", "--ansi-12"],
  ["brightMagenta", "--ansi-13"],
  ["brightCyan", "--ansi-14"],
  ["brightWhite", "--ansi-15"],
] as const;

export function xtermTheme(tokens: TokenReader): ITheme {
  const read = (name: string, fallback: string) => {
    const value = tokens(name).trim();
    return value.length > 0 ? value : fallback;
  };

  const theme: ITheme = {
    background: read("--background", FALLBACK.background as string),
    foreground: read("--foreground", FALLBACK.foreground as string),
    cursor: read("--primary", FALLBACK.cursor as string),
    // The cursor sits on the terminal's own background; a light page needs the inverse of the cursor.
    cursorAccent: read("--background", FALLBACK.cursorAccent as string),
    selectionBackground: read("--selection", FALLBACK.selectionBackground as string),
  };

  for (const [slot, token] of ANSI_TOKENS) {
    theme[slot] = read(token, FALLBACK[slot] as string);
  }

  return theme;
}

/**
 * The terminal's font: the app's mono face (the theme's `--font-mono`, bundled with the app), then the monospace
 * faces Windows and macOS ship, for the moment before it loads.
 */
export const TERMINAL_FONT_FAMILY =
  '"Geist Mono Variable", "Cascadia Mono", Consolas, ui-monospace, SFMono-Regular, Menlo, monospace';

/**
 * Waits for the terminal's webfont. xterm measures its cell once, when it opens, and never again, so a terminal opened
 * before the face arrives lays every glyph out on the fallback's widths. Settles either way: a face that cannot load
 * leaves the fallback, which is what the terminal would show anyway.
 */
export function terminalFontReady(fontSize: number): Promise<unknown> {
  return document.fonts.load(`${fontSize}px "Geist Mono Variable"`).catch(() => undefined);
}
