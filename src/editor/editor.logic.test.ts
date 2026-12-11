import { describe, expect, it } from "vite-plus/test";

import {
  basename,
  dirname,
  fileProblem,
  fileProblemMessage,
  formatBytes,
  isAbsolutePath,
  isSamePath,
  relativePath,
  joinPath,
  languageForPath,
  rgbaToHex,
  MAX_EDITABLE_BYTES,
  resolvePath,
  resolveThemeMode,
  tabKey,
  tabSubtitle,
  tabTitle,
} from "./editor.logic";

describe("paths", () => {
  it("splits either separator", () => {
    expect(basename("/a/b/c.ts")).toBe("c.ts");
    expect(basename("C:\\work\\app.tsx")).toBe("app.tsx");
    expect(basename("file")).toBe("file");
    expect(dirname("/a/b/c.ts")).toBe("/a/b");
    expect(dirname("c.ts")).toBe(null);
  });

  it("names a path from its project's root, and leaves one outside it whole", () => {
    expect(relativePath("/repo", "/repo/src/app.ts")).toBe("src/app.ts");
    expect(relativePath("/repo/", "/repo/src")).toBe("src");
    expect(relativePath("C:\\repo", "C:\\repo\\src\\app.ts")).toBe("src/app.ts");
    expect(relativePath("/repo", "/repository/app.ts")).toBe("/repository/app.ts");
  });

  it("joins a host-relative path without doubling the separator", () => {
    expect(joinPath("/repo", "src/app.ts")).toBe("/repo/src/app.ts");
    expect(joinPath("/repo/", "/src/app.ts")).toBe("/repo/src/app.ts");
    expect(joinPath("/repo", "")).toBe("/repo");
  });

  it("resolves a changed path against the folder the host watched", () => {
    expect(resolvePath("/repo", "src/app.ts")).toBe("/repo/src/app.ts");
    expect(resolvePath("/repo", "/elsewhere/app.ts")).toBe("/elsewhere/app.ts");
    expect(resolvePath("/repo", "C:\\other\\app.ts")).toBe("C:\\other\\app.ts");
    expect(isAbsolutePath("src/app.ts")).toBe(false);
    expect(isAbsolutePath("/repo/app.ts")).toBe(true);
    expect(isAbsolutePath("C:/repo/app.ts")).toBe(true);
  });

  it("compares paths across separators", () => {
    expect(isSamePath("/repo/src/app.ts", "/repo/src/app.ts")).toBe(true);
    expect(isSamePath("C:\\repo\\app.ts", "C:/repo/app.ts")).toBe(true);
    expect(isSamePath("/repo/a.ts", "/repo/b.ts")).toBe(false);
  });
});

describe("languageForPath", () => {
  it("reads the extension", () => {
    expect(languageForPath("/src/app.tsx")).toBe("typescript");
    expect(languageForPath("/src/main.rs")).toBe("rust");
    expect(languageForPath("/README.md")).toBe("markdown");
    expect(languageForPath("/Cargo.toml")).toBe("ini");
    expect(languageForPath("/run.sh")).toBe("shell");
  });

  it("reads a known file name and ignores case", () => {
    expect(languageForPath("/repo/Dockerfile")).toBe("dockerfile");
    expect(languageForPath("/repo/APP.JS")).toBe("javascript");
  });

  it("falls back to plain text", () => {
    expect(languageForPath("/repo/.gitignore")).toBe("plaintext");
    expect(languageForPath("/repo/LICENSE")).toBe("plaintext");
    expect(languageForPath("/repo/binary.zzz")).toBe("plaintext");
  });
});

describe("tab identity", () => {
  it("is stable per tab and distinct across kinds", () => {
    expect(tabKey({ kind: "file", path: "/a.ts" })).toBe("file:/a.ts");
    expect(tabKey({ kind: "diff", cwd: "/repo" })).toBe("diff:/repo::worktree");
    expect(tabKey({ kind: "diff", cwd: "/repo", staged: true })).toBe("diff:/repo::staged");
    expect(tabKey({ kind: "checkpoint", threadId: "t1", ordinal: 3 })).toBe("checkpoint:t1:3");
  });

  it("titles the kinds of tab", () => {
    expect(tabTitle({ kind: "file", path: "/a/b/c.ts" })).toBe("c.ts");
    expect(tabTitle({ kind: "diff", cwd: "/repo" })).toBe("Changes");
    expect(tabTitle({ kind: "diff", cwd: "/repo", path: "/repo/src/a.ts" })).toBe("a.ts");
    expect(tabTitle({ kind: "checkpoint", threadId: "t1", ordinal: 2 })).toBe("Checkpoint 2");
    expect(tabSubtitle({ kind: "file", path: "/a.ts" })).toBe(null);
    expect(tabSubtitle({ kind: "diff", cwd: "/repo", staged: true })).toBe("Staged in repo");
  });
});

describe("theme", () => {
  it("follows the attribute, then the system", () => {
    expect(resolveThemeMode("dark", false)).toBe("dark");
    expect(resolveThemeMode("light", true)).toBe("light");
    expect(resolveThemeMode("system", true)).toBe("dark");
    expect(resolveThemeMode("system", false)).toBe("light");
    expect(resolveThemeMode(undefined, true)).toBe("dark");
  });
});

describe("files the editor refuses", () => {
  it("names the reason", () => {
    expect(fileProblem({ text: "hi", binary: false, size: 2 })).toBe(null);
    expect(fileProblem({ text: null, binary: true, size: 2 })).toBe("binary");
    expect(fileProblem({ text: "", binary: false, size: MAX_EDITABLE_BYTES + 1 })).toBe("tooLarge");
    expect(fileProblem({ text: null, binary: false, size: 2 })).toBe("unreadable");
  });

  it("says so in a sentence", () => {
    expect(fileProblemMessage("binary", 10)).toContain("binary");
    expect(fileProblemMessage("tooLarge", 5 * 1024 * 1024)).toContain("5.0 MB");
    expect(fileProblemMessage("unreadable", 10)).toContain("could not be read");
  });

  it("formats sizes for people", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });
});

describe("rgbaToHex", () => {
  it("writes an opaque colour as six digits and a translucent one as eight", () => {
    expect(rgbaToHex(18, 18, 18, 255)).toBe("#121212");
    expect(rgbaToHex(0, 0, 0, 15)).toBe("#0000000f");
  });
});
