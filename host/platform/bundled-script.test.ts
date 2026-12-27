import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { installBundledScript } from "./bundled-script.ts";

const data = mkdtempSync(join(tmpdir(), "m4code-bundled-"));
afterAll(() => rmSync(data, { recursive: true, force: true }));

describe("a bundled script", () => {
  it("goes into a folder named after its content", () => {
    const a = installBundledScript(data, "claude-sdk", "console.log('a');");
    const b = installBundledScript(data, "claude-sdk", "console.log('b');");
    expect(a).not.toBe(b);
    expect([readFileSync(a, "utf8"), readFileSync(b, "utf8")]).toEqual(["console.log('a');", "console.log('b');"]);
    // FNV-1a, so an installed host keeps using the folder an earlier one wrote.
    expect(basename(dirname(installBundledScript(data, "x", "a")))).toBe("x-af63dc4c8601ec8c");
  });

  it("is not rewritten when it is there already, and is mended when it is not", () => {
    const path = installBundledScript(data, "claude-sdk", "same");
    const then = new Date(2000, 0, 1);
    utimesSync(path, then, then);
    expect(installBundledScript(data, "claude-sdk", "same")).toBe(path);
    expect(statSync(path).mtimeMs).toBe(then.getTime());
    writeFileSync(path, "cut");
    installBundledScript(data, "claude-sdk", "same");
    expect(readFileSync(path, "utf8")).toBe("same");
  });

  it("removes this prefix's folders unused for a week, and keeps recent ones, other prefixes and other names", () => {
    const stale = dirname(installBundledScript(data, "claude-sdk", "stale source"));
    const recent = dirname(installBundledScript(data, "claude-sdk", "recent source"));
    const other = dirname(installBundledScript(data, "typescript-language-server", "other prefix"));
    const stranger = join(data, "claude-sdk-not-a-hash");
    mkdirSync(stranger);
    const longAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (const folder of [stale, stranger, other]) utimesSync(folder, longAgo, longAgo);
    installBundledScript(data, "claude-sdk", "new source");
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(stranger)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });
});
