import { beforeEach, describe, expect, it } from "vite-plus/test";

import { applyTheme, clientRunningAs, favoriteModelsSetting, sharedSettingsAvailable, toggledFavoriteModel } from "./settings.logic";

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

describe("clientRunningAs", () => {
  it("names the browser and system a web client runs in", () => {
    expect(
      clientRunningAs(
        { kind: "mobile", platformName: "web" },
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Safari on iPhone");
    expect(
      clientRunningAs(
        { kind: "browser", platformName: "web" },
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36",
      ),
    ).toBe("Chrome on macOS");
  });

  it("names the desktop platform", () => {
    expect(clientRunningAs({ kind: "desktop", platformName: "macos" }, "")).toBe("macOS desktop");
    expect(clientRunningAs({ kind: "desktop", platformName: "windows" }, "")).toBe("Windows desktop");
  });
});

describe("sharedSettingsAvailable", () => {
  it("requires an open host when hosts are known", () => {
    expect(sharedSettingsAvailable([])).toBe(true);
    expect(sharedSettingsAvailable([{ status: "reconnecting" }, { status: "open" }])).toBe(true);
    expect(sharedSettingsAvailable([{ status: "offline" }, { status: "reconnecting" }])).toBe(false);
  });
});
