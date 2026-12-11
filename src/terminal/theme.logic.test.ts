import { describe, expect, it } from "vite-plus/test";

import { TERMINAL_FONT_FAMILY, xtermTheme } from "./theme.logic";

/** A reader over a token map, the way `getComputedStyle` returns them. */
function tokens(values: Record<string, string>) {
  return (name: string) => values[name] ?? "";
}

describe("xtermTheme", () => {
  it("reads the app's tokens", () => {
    const theme = xtermTheme(
      tokens({
        "--background": "#101010",
        "--foreground": "#eeeeee",
        "--primary": "#ff0000",
        "--selection": "#444444",
        "--ansi-1": "#111111",
        "--ansi-15": "#fefefe",
      }),
    );
    expect(theme.background).toBe("#101010");
    expect(theme.foreground).toBe("#eeeeee");
    expect(theme.cursor).toBe("#ff0000");
    expect(theme.selectionBackground).toBe("#444444");
    expect(theme.red).toBe("#111111");
    expect(theme.brightWhite).toBe("#fefefe");
  });

  it("falls back to the dark palette when a token is missing or blank", () => {
    const theme = xtermTheme(tokens({ "--background": "   " }));
    expect(theme.background).toBe("#121212");
    expect(theme.green).toBe("#98c379");
    expect(theme.brightBlack).toBe("#5c6370");
  });

  it("draws the cursor in the page's own background", () => {
    const theme = xtermTheme(tokens({ "--background": "#ffffff" }));
    expect(theme.cursorAccent).toBe("#ffffff");
  });

  it("asks for the app's mono face", () => {
    expect(TERMINAL_FONT_FAMILY.startsWith('"JetBrains Mono')).toBe(true);
  });
});
