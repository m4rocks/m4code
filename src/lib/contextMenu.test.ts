import { describe, expect, it } from "vite-plus/test";

import { blocksBrowserMenu } from "./contextMenu";

describe("right-click menu", () => {
  it("leaves every target to the desktop window's own menu", () => {
    const link = document.createElement("a");
    link.href = "https://example.com";
    expect(blocksBrowserMenu(link, true)).toBe(false);
    expect(blocksBrowserMenu(document.createElement("div"), true)).toBe(false);
    expect(blocksBrowserMenu(null, true)).toBe(false);
  });

  it("keeps the browser menu off outside text fields in a tab", () => {
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const span = document.createElement("span");
    editable.append(span);
    const link = document.createElement("a");
    expect(blocksBrowserMenu(link, false)).toBe(true);
    expect(blocksBrowserMenu(document.createElement("div"), false)).toBe(true);
    expect(blocksBrowserMenu(document.createElement("input"), false)).toBe(false);
    expect(blocksBrowserMenu(document.createElement("textarea"), false)).toBe(false);
    expect(blocksBrowserMenu(span, false)).toBe(false);
    expect(blocksBrowserMenu(null, false)).toBe(true);
  });
});
