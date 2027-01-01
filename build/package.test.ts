import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, matchesGlob, resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";

const root = resolve(import.meta.dirname, "..");
// electron-builder's own YAML parser, which is not a dependency of this project.
const builder = createRequire(createRequire(import.meta.url).resolve("electron-builder/package.json"));
const yaml = createRequire(builder.resolve("app-builder-lib/package.json"))("js-yaml") as { load(text: string): unknown };
const config = yaml.load(readFileSync(join(root, "electron-builder.yml"), "utf8")) as {
  win: { files: { filter: string[] }[]; asarUnpack: string[] };
};
const { win, ...everywhere } = config;

/** MXC's program, which holds an agent's writes to its project on Windows. */
describe("wxc-exec.exe in the packages", () => {
  const sdk = "node_modules/@microsoft/mxc-sdk";
  const wanted = [`${sdk}/package.json`, `${sdk}/LICENSE.md`, `${sdk}/bin/x64/wxc-exec.exe`];

  it("goes into the Windows app with its license, outside the archive, and nothing else of the SDK does", () => {
    // A set of files: electron-builder ignores plain strings under `win` that add something from `node_modules`.
    const patterns = win.files.flatMap((set) => set.filter).map((pattern) => pattern.replaceAll("${arch}", "x64"));
    expect(patterns).toEqual([`${sdk}/{package.json,LICENSE.md}`, `${sdk}/bin/x64/wxc-exec.exe`]);
    for (const file of wanted) {
      expect(existsSync(join(root, file)), file).toBe(true);
      expect(patterns.some((pattern) => matchesGlob(file, pattern)), file).toBe(true);
      expect(win.asarUnpack.some((pattern) => matchesGlob(file, pattern)), file).toBe(true);
    }
  });

  it("stays out of every other package", () => {
    expect(JSON.stringify(everywhere)).not.toMatch(/@microsoft|mxc|wxc/);
    expect(readFileSync(join(root, "build/server.mjs"), "utf8")).not.toMatch(/@microsoft|mxc|wxc/);
  });

  it("is installed at an exact version, where electron-builder looks", () => {
    const { dependencies } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies: Record<string, string> };
    expect(dependencies["@microsoft/mxc-sdk"]).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
