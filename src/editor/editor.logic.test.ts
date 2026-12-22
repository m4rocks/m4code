import { describe, expect, it } from "vite-plus/test";

import { isImagePath, isTransientLspError, scopeCapabilities, tabKey } from "./editor.logic";

it("previews supported image extensions without matching directories or unrelated binaries", () => {
  for (const ext of ["PNG", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "svg"]) {
    expect(isImagePath(`assets/Icon.${ext}`)).toBe(true);
  }
  expect(isImagePath("logo.svg/index.ts")).toBe(false);
  expect(isImagePath("close.zip")).toBe(false);
});

describe("tabKey", () => {
  it("keeps reviews of the same path separate across desktops and conversations", () => {
    const tab = { kind: "diff" as const, cwd: "/repo", hostId: "desktop", threadId: "one" };
    expect(tabKey(tab)).not.toBe(tabKey({ ...tab, hostId: "laptop" }));
    expect(tabKey(tab)).not.toBe(tabKey({ ...tab, threadId: "two" }));
  });

  it("gives one file one tab, whichever separator named it", () => {
    expect(tabKey({ kind: "file", path: "C:\\w\\src\\main.tsx" })).toBe(tabKey({ kind: "file", path: "C:\\w/src/main.tsx" }));
  });
});

describe("tabKey on Windows drive letters", () => {
  it("treats the host's C: and a file URI's c: as the same file", () => {
    expect(tabKey({ kind: "file", path: "c:\\w\\a.ts" })).toBe(tabKey({ kind: "file", path: "C:/w/a.ts" }));
  });
});

describe("scopeCapabilities", () => {
  it("limits every offered feature to the server's languages and leaves the rest", () => {
    const capabilities: Record<string, unknown> = {
      hoverProvider: true,
      completionProvider: { triggerCharacters: ["."] },
      renameProvider: false,
      textDocumentSync: 2,
    };
    scopeCapabilities(capabilities, ["rust"]);
    expect(capabilities).toEqual({
      hoverProvider: { documentSelector: [{ language: "rust" }] },
      completionProvider: { triggerCharacters: ["."], documentSelector: [{ language: "rust" }] },
      renameProvider: false,
      textDocumentSync: 2,
    });
  });
});

describe("isTransientLspError", () => {
  it("quiets stale answers and rust-analyzer's catching up, and nothing else", () => {
    expect(isTransientLspError("textDocument/hover", { code: -32801, message: "content modified" })).toBe(true);
    expect(isTransientLspError("textDocument/inlayHint", { code: -32802, message: "server cancelled the request" })).toBe(true);
    expect(isTransientLspError("textDocument/hover", { code: -32603, message: "file not found: c:\\a.rs" })).toBe(true);
    expect(isTransientLspError("textDocument/foldingRange", { code: -32603, message: "Invalid offset LineCol { line: 1, col: 2 }" })).toBe(true);
    expect(isTransientLspError("textDocument/diagnostic", { code: -32802, message: "server cancelled the request" })).toBe(false);
    expect(isTransientLspError("textDocument/rename", { code: -32603, message: "No references found at position" })).toBe(false);
  });
});
