import { describe, expect, it } from "vite-plus/test";

import { isLocalFileHref, linkTarget } from "./link.logic";

describe("linkTarget", () => {
  it("opens a Windows path the agent wrote whole, line suffix dropped", () => {
    expect(linkTarget("C:/w/tree/src/a.ts:12", "C:/w/main")).toEqual({ kind: "file", path: "C:/w/tree/src/a.ts" });
  });

  it("opens a file:// URL as the path it names", () => {
    expect(linkTarget("file:///C:/w/tree/my%20a.ts", null)).toEqual({ kind: "file", path: "C:/w/tree/my a.ts" });
    expect(linkTarget("file:///home/me/a.ts", null)).toEqual({ kind: "file", path: "/home/me/a.ts" });
  });

  it("resolves a relative link against the session's folder", () => {
    expect(linkTarget("src/a.ts#L10-L20", "C:/w/tree")).toEqual({ kind: "file", path: "C:/w/tree/src/a.ts" });
  });
});

describe("isLocalFileHref", () => {
  it("keeps local files past the URL check and nothing else", () => {
    expect(isLocalFileHref("C:/w/a.ts")).toBe(true);
    expect(isLocalFileHref("file:///w/a.ts")).toBe(true);
    expect(isLocalFileHref("javascript:alert(1)")).toBe(false);
  });
});
