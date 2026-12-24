import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { pathKey } from "../platform/paths.ts";
import { branchAt, detect, folderOf, isMain, mainCheckout, mainCheckoutOf, workspaceDetails } from "./info.ts";
import { commitAll, repo, run, sh, tempDir } from "./test-repo.ts";

const committed = async (folder?: string) => {
  const root = await repo(folder);
  await commitAll(root, "init");
  return root;
};

describe("detect", () => {
  it("tells a worktree inside the main checkout apart from it", async () => {
    const main = await committed(join(tempDir(), "main"));
    const tree = join(main, ".claude", "worktrees", "fix");
    await sh(main, "worktree", "add", "-q", "-b", "fix", tree);
    mkdirSync(join(tree, "src"));

    const info = (await run(detect(main)))!;
    expect(pathKey(mainCheckout(info))).toBe(pathKey(main));
    const folder = folderOf(info, join(tree, "src"))!;
    expect(pathKey(folder)).toBe(pathKey(tree));
    expect(isMain(info, folder)).toBe(false);
    expect(branchAt(info, join(tree, "src"))).toBe("fix");
    expect(pathKey(folderOf(info, join(main, "src"))!)).toBe(pathKey(main));

    const from = (await run(detect(tree)))!;
    expect(from.isWorktree).toBe(true);
    expect(pathKey(mainCheckout(from))).toBe(pathKey(main));
    expect(isMain(from, from.root)).toBe(false);
    expect(from.worktrees).toEqual([main]);
    expect(from.worktreeBranches).toEqual([[main, "main"]]);
    // libgit2 keeps git's forward slashes from the worktree's `.git` file on Windows.
    expect(mainCheckoutOf(tree)).toBe(process.platform === "win32" ? main.replaceAll("\\", "/") : main);
    expect(workspaceDetails(join(tree, "src"))).toEqual({ checkout: tree, project: main, branch: "fix" });
  });

  it("finds nothing outside a repository", async () => {
    expect(await run(detect(tempDir()))).toBeNull();
  });

  it("names a detached HEAD by its commit, and reads packed refs", async () => {
    const root = await committed();
    await sh(root, "pack-refs", "--all");
    expect((await run(detect(root)))!.branch).toBe("main");
    const head = (await sh(root, "rev-parse", "HEAD")).trim();
    await sh(root, "checkout", "-q", "--detach");
    expect((await run(detect(root)))!.branch).toBe(`detached ${head.slice(0, 7)}`);
  });

  it("calls a repository unborn only while it has no ref and is on the initial branch", async () => {
    const root = tempDir();
    const initial = (await sh(root, "config", "--get", "init.defaultBranch").catch(() => "")).trim() || "master";
    await sh(root, "init", "-q", "-b", initial);
    const info = (await run(detect(root)))!;
    expect([info.branch, info.unborn]).toEqual([initial, true]);
    await sh(root, "symbolic-ref", "HEAD", "refs/heads/elsewhere-unborn");
    expect((await run(detect(root)))!.unborn).toBe(false);
    expect((await run(detect(await committed())))!.unborn).toBe(false);
  });

  it("reads the system default branch even when GIT_CONFIG_NOSYSTEM is set for git commands", async () => {
    const root = tempDir();
    const config = join(tempDir(), "gitconfig");
    writeFileSync(config, "[init]\n\tdefaultBranch = main\n");
    const [nosystem, system] = [process.env["GIT_CONFIG_NOSYSTEM"], process.env["GIT_CONFIG_SYSTEM"]];
    process.env["GIT_CONFIG_NOSYSTEM"] = "1";
    process.env["GIT_CONFIG_SYSTEM"] = config;
    try {
      await sh(root, "init", "-q", "-b", "main");
      expect((await run(detect(root)))!.unborn).toBe(true);
    } finally {
      if (nosystem === undefined) delete process.env["GIT_CONFIG_NOSYSTEM"];
      else process.env["GIT_CONFIG_NOSYSTEM"] = nosystem;
      if (system === undefined) delete process.env["GIT_CONFIG_SYSTEM"];
      else process.env["GIT_CONFIG_SYSTEM"] = system;
    }
  });

  it("keeps listing a worktree whose folder is gone, without a branch", async () => {
    const main = await committed();
    const tree = join(tempDir(), "gone");
    await sh(main, "worktree", "add", "-q", "-b", "gone", tree);
    rmSync(tree, { recursive: true });
    const info = (await run(detect(main)))!;
    expect(info.worktrees.map(pathKey)).toEqual([pathKey(tree)]);
    expect(info.worktreeBranches).toEqual([]);
  });
});
