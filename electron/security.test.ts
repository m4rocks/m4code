import { describe, expect, it } from "vite-plus/test";

import { allowsPermission, isExternal, originOf } from "./security.ts";

describe("what leaves the app", () => {
  it("is web and mail links only", () => {
    for (const url of ["https://a.example", "http://a.example", "mailto:a@b.c"]) expect(isExternal(url)).toBe(true);
    for (const url of ["file:///c:/x.exe", "m4code://pair", "javascript:alert(1)", " https://a", "ms-settings:x"]) expect(isExternal(url)).toBe(false);
  });
});

describe("permissions", () => {
  const page = "m4code-window://app";
  it("are refused unless the client uses them and the page asks", () => {
    expect(allowsPermission("clipboard-read", `${page}/index.html`, page)).toBe(true);
    expect(allowsPermission("media", page, page)).toBe(false);
    expect(allowsPermission("notifications", page, page)).toBe(false);
    expect(allowsPermission("clipboard-read", "https://evil.example", page)).toBe(false);
    expect(allowsPermission("clipboard-read", "m4code-window://other", page)).toBe(false);
    expect(allowsPermission("clipboard-read", "", page)).toBe(false);
    expect(originOf("m4code-window://app/a?b")).toBe(page);
  });
});
