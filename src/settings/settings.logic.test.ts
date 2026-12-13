import { beforeEach, describe, expect, it } from "vite-plus/test";

import { applyTheme } from "./settings.logic";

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
