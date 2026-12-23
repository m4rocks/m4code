import { describe, expect, it } from "vite-plus/test";

import { githubItem, isLocalFileHref, linkTarget } from "./link.logic";

describe("linkTarget", () => {
  it("opens a Windows path the agent wrote whole, line suffix dropped", () => {
    expect(linkTarget("C:/w/tree/src/a.ts:12", "C:/w/main")).toEqual({ kind: "file", path: "C:/w/tree/src/a.ts" });
  });

  it("opens a file:// URL as the path it names", () => {
    expect(linkTarget("file:///C:/w/tree/my%20a.ts", null)).toEqual({ kind: "file", path: "C:/w/tree/my a.ts" });
    expect(linkTarget("file:///home/me/a.ts", null)).toEqual({ kind: "file", path: "/home/me/a.ts" });
  });

  it("decodes image names once and keeps literal percent signs", () => {
    expect(linkTarget("art/My%20icon.png", "/app")).toEqual({ kind: "file", path: "/app/art/My icon.png" });
    expect(linkTarget("/art/50%.jpg", null)).toEqual({ kind: "file", path: "/art/50%.jpg" });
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

describe("githubItem", () => {
  it("recognizes issue and pull request URLs for any repository", () => {
    expect(githubItem("https://github.com/Other/Repo/pull/211/files#diff")).toEqual({ repo: "other/repo", pull: true, number: 211 });
    expect(githubItem("https://github.com/a/b/issues/3")).toEqual({ repo: "a/b", pull: false, number: 3 });
    expect(githubItem("https://github.com.evil/a/b/issues/3")).toBeNull();
    expect(githubItem("https://github.com/a/b/issues/0")).toBeNull();
  });
});

it("opens a file named with a line or a range of lines", () => {
  for (const [href, path] of [["README.md:12", "/r/README.md"], ["src/a.ts:10-20", "/r/src/a.ts"], ["src/a.ts:10:2", "/r/src/a.ts"]] as const) {
    expect(linkTarget(href, "/r")).toMatchObject({ path });
  }
  expect(isLocalFileHref("README.md:12")).toBe(true);
  expect(isLocalFileHref("127.0.0.1:3000")).toBe(false);
  for (const href of ["tel:123", "localhost:3000", "api.localhost:3000", "javascript:1"]) {
    expect(isLocalFileHref(href)).toBe(false);
    expect(linkTarget(href, "/r")).toEqual({ kind: "none" });
  }
});
