import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { filesOf, list, rankPaths } from "./files.ts";
import { ignoreRules } from "./files/ignore.ts";
import { repo, sh, tempDir, write } from "./git/test-repo.ts";

const names = async (root: string, limit = 100) => (await list(root, limit)).nodes.map((node) => node.name);
const relative = async (root: string) => {
  const listing = await list(root, 1000);
  return filesOf(listing.nodes).map((path) => path.slice(listing.root.length + 1).replaceAll("\\", "/"));
};

describe("list", () => {
  it("lists folders first without ignored files or .git", async () => {
    const root = await repo();
    write(root, { ".gitignore": "target/\n*.log\n", "target/out": "", "debug.log": "", "src/main.rs": "", "README.md": "" });
    expect(await names(root)).toEqual(["src", ".gitignore", "README.md"]);
  });

  it("judges by the rules alone, with negations, :names and nested repositories", async () => {
    const root = await repo();
    write(root, {
      ".gitignore": "*.log\n!keep.log\nbuild/*\n!build/kept\n:odd\n",
      "tracked.log": "",
      "keep.log": "",
      "build/kept": "",
      "build/out": "",
      "[x].txt": "",
      "nested/.gitignore": "*.tmp\n",
      "nested/a.tmp": "",
      "nested/a.log": "",
    });
    await sh(root, "add", "-f", "tracked.log");
    await repo(join(root, "nested"));
    expect(await relative(root)).toEqual(["build/kept", "nested/.gitignore", "nested/a.log", ".gitignore", "[x].txt", "keep.log"]);
    // Also from inside an ignored folder of the repository around it.
    write(root, { ".gitignore": "vendor/\n", "vendor/a": "" });
    expect(await relative(join(root, "vendor"))).toEqual([]);
  });

  it("stops at the limit and says so", async () => {
    const root = tempDir();
    write(root, { "a/1": "", "a/2": "", "b": "" });
    const listing = await list(root, 2);
    expect([listing.atLimit, filesOf(listing.nodes).length, listing.nodes.length]).toEqual([true, 1, 1]);
    expect((await list(root, 100)).atLimit).toBe(false);
  });

  it("answers batch after batch from one process, and hides nothing outside the work tree", async () => {
    const root = await repo();
    write(root, { ".gitignore": "*.log\n" });
    const rules = ignoreRules(root);
    expect(await rules.hidden([join(root, "a.log"), join(root, "b"), join(tempDir(), "out.log")])).toEqual([true, false, false]);
    expect(await rules.hidden([join(root, "c.log")])).toEqual([true]);
    await rules.close();
  });
});

describe("rankPaths", () => {
  it("prefers filename and contiguous matches", () => {
    expect(rankPaths("abc", ["src/a/b/c.ts", "src/abc.ts", "other/x.ts"], 10)).toEqual([1, 0]);
  });

  it("puts a match in the file name above one in its folders", () => {
    expect(rankPaths("ab", ["ab/xx", "xxxxxxxx/ab"], 2)).toEqual([1, 0]);
  });

  it("ignores spaces, puts shorter paths then earlier ones first, and limits", () => {
    expect(rankPaths(" A b ", ["xx/ab", "x/ab", "y/ab", "😀/ab"], 3)).toEqual([1, 2, 0]);
  });
});
