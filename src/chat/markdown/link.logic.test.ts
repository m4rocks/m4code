import { describe, expect, it } from "vite-plus/test";

import { filePathOf, linkTarget } from "./link.logic";

describe("filePathOf", () => {
  it("reads a relative path the way an agent writes it", () => {
    expect(filePathOf("src/foo.ts")).toBe("src/foo.ts");
    expect(filePathOf("./src/foo.ts")).toBe("src/foo.ts");
    expect(filePathOf("src/foo.ts:42")).toBe("src/foo.ts");
    expect(filePathOf("src/foo.ts:42:7")).toBe("src/foo.ts");
    expect(filePathOf("src/foo.ts#L42")).toBe("src/foo.ts");
  });

  it("keeps an absolute path whole", () => {
    expect(filePathOf("/repo/src/foo.ts")).toBe("/repo/src/foo.ts");
    expect(filePathOf("C:/repo/foo.ts:7")).toBe("C:/repo/foo.ts");
  });

  it("names no file for anything else", () => {
    expect(filePathOf("")).toBe(null);
    expect(filePathOf("#section")).toBe(null);
    expect(filePathOf("tel:+1234")).toBe(null);
    expect(filePathOf("javascript:alert(1)")).toBe(null);
  });
});

describe("linkTarget", () => {
  it("sends web and mail links out of the app", () => {
    expect(linkTarget("https://example.com/a", "/repo")).toEqual({
      kind: "external",
      href: "https://example.com/a",
    });
    expect(linkTarget("mailto:dev@example.com", null)).toEqual({
      kind: "external",
      href: "mailto:dev@example.com",
    });
  });

  it("resolves a relative path against the session folder for the editor", () => {
    expect(linkTarget("src/foo.ts:42", "/repo")).toEqual({ kind: "file", path: "/repo/src/foo.ts" });
    expect(linkTarget("/elsewhere/foo.ts", "/repo")).toEqual({ kind: "file", path: "/elsewhere/foo.ts" });
  });

  it("leaves a link with nowhere to go inert", () => {
    expect(linkTarget("src/foo.ts", null)).toEqual({ kind: "none" });
    expect(linkTarget("tel:+1234", "/repo")).toEqual({ kind: "none" });
    expect(linkTarget("", "/repo")).toEqual({ kind: "none" });
  });
});
