import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { contentSecurityPolicy, fileFor, webFiles } from "./web.ts";

const hash = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
const root = mkdtempSync(join(tmpdir(), "m4code-web-"));
writeFileSync(join(root, "index.html"), '<script type="importmap">\r\n{"imports":{}}\r\n</script><script type="module" src="/a.js"></script>');
writeFileSync(join(root, "a.js"), "export {}");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const scripts = (policy: string) => policy.split("; ").find((part) => part.startsWith("script-src "))!;

describe("contentSecurityPolicy", () => {
  it("allows the inline import map by its hash, as the parser reads it, and nothing else inline", () => {
    const policy = contentSecurityPolicy('<script type="importmap">\r\n{}\r\n</script><script src="/x.js"></script>');
    expect(scripts(policy)).toBe(`script-src 'self' 'wasm-unsafe-eval' ${hash("\n{}\n")}`);
  });

  it("allows an inline handler by its hash", () => {
    expect(scripts(contentSecurityPolicy('<button onclick="location.reload()">'))).toBe(
      `script-src 'self' 'wasm-unsafe-eval' 'unsafe-hashes' ${hash("location.reload()")}`,
    );
  });
});

describe("fileFor", () => {
  it("stays inside the folder", () => {
    expect(fileFor(root, "/")).toBe(join(root, "index.html"));
    expect(fileFor(root, "/assets/a.js")).toBe(join(root, "assets", "a.js"));
    expect(fileFor(root, "/..%2F..%2Fsecret")).toBeNull();
    expect(fileFor(root, "/%5c..%5c..%5csecret")).toBe(process.platform === "win32" ? null : join(root, "\\..\\..\\secret"));
    expect(fileFor(root, "/%")).toBeNull();
    expect(fileFor(root, "/a%00")).toBeNull();
  });
});

describe("webFiles", () => {
  it("serves the app's files with the page's policy and nothing for another host", async () => {
    const serve = webFiles(root);
    const script = await serve("m4code-window://app/a.js");
    expect(script.status).toBe(200);
    expect(script.headers["content-type"]).toContain("javascript");
    expect(scripts(script.headers["content-security-policy"]!)).toContain(hash('\n{"imports":{}}\n'));
    expect((await serve("m4code-window://other/a.js")).status).toBe(404);
    expect((await serve("m4code-window://app/missing")).status).toBe(404);
  });
});
