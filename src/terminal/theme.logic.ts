import type { ITheme } from "@xterm/xterm";

/**
 * The terminal's palette, read from the app's theme tokens so a terminal follows dark and light with the rest of
 * the window instead of carrying a second set of colors. The pane hands in `getComputedStyle`'s reader.
 */

export type TokenReader = (name: string) => string;

/** xterm's names for the 16 colours, in the order of the `--ansi-*` tokens. */
const ANSI = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const;

/** A token the page does not define is left out, and xterm's own colour stands. */
export function xtermTheme(tokens: TokenReader): ITheme {
  const read = (name: string) => tokens(name).trim() || undefined;
  return {
    background: read("--card"),
    foreground: read("--foreground"),
    cursor: read("--primary"),
    // The cursor sits on the terminal's own background; a light page needs the inverse of the cursor.
    cursorAccent: read("--card"),
    selectionBackground: read("--selection"),
    ...Object.fromEntries(ANSI.map((slot, index) => [slot, read(`--ansi-${index}`)])),
  };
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
