import { beforeEach, describe, expect, it } from "vite-plus/test";

import { applyTheme, favoriteModelsSetting, toggledFavoriteModel } from "./settings.logic";

function colors(): string[] {
  return [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map((meta) => meta.content);
}

describe("applyTheme", () => {
  beforeEach(() => {
    document.head.innerHTML = `
      <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#121212" />
      <meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff" />`;
  });

  it("paints the status bar in the chosen theme whatever the system scheme", () => {
    applyTheme("light");
    expect(colors()).toEqual(["#ffffff", "#ffffff"]);
    applyTheme("dark");
    expect(colors()).toEqual(["#121212", "#121212"]);
  });

  it("hands the status bar back to the system scheme", () => {
    applyTheme("light");
    applyTheme("system");
    expect(colors()).toEqual(["#121212", "#ffffff"]);
  });
});

describe("favoriteModelsSetting", () => {
  it("reads, filters, and deduplicates persisted favorite model keys", () => {
    expect(favoriteModelsSetting(null)).toEqual([]);
    expect(favoriteModelsSetting({ client: { favoriteModels: "invalid" } })).toEqual([]);
    expect(
      favoriteModelsSetting({
        client: { favoriteModels: ["claude:sonnet", "", 42, "codex:gpt-5.4", "claude:sonnet"] },
      }),
    ).toEqual(["claude:sonnet", "codex:gpt-5.4"]);
  });

  it("toggles a key on and off while preserving order", () => {
    expect(toggledFavoriteModel(["claude:sonnet"], "codex:gpt-5.4")).toEqual(["claude:sonnet", "codex:gpt-5.4"]);
    expect(toggledFavoriteModel(["claude:sonnet", "codex:gpt-5.4"], "claude:sonnet")).toEqual(["codex:gpt-5.4"]);
  });
});
