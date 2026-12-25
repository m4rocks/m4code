import { describe, expect, it } from "vite-plus/test";

import { branches, checkBranchName, createBranch, switchBranch } from "./commit.ts";
import { gitSucceeds } from "./exec.ts";
import { commitAll, refused, repo, run, sh, tempDir } from "./test-repo.ts";
import { join } from "node:path";

describe("branches", () => {
  it("has git's branch name rules and rejects options", async () => {
    const names = [
      "main", "feat/x.y_z-1", "release/1.0", "a@b", "é", "A-1", "", "-x", "--orphan=x", "a b", "a\tb", "a..b",
      "a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b", "a/", "a.", ".a", "a//b", "a/.b", "x.lock", "a.lock/b",
      "a@", "HEAD",
    ];
    const tmp = tempDir();
    for (const name of names) {
      const git = await run(gitSucceeds(tmp, ["check-ref-format", "--branch", name]));
      expect(checkBranchName(name) === null, name).toBe(git);
    }
    expect(checkBranchName("-f")).toBe("“-f” is not a valid branch name.");
  });

  it("lists, creates and switches", async () => {
    const root = await repo();
    await commitAll(root, "one");
    const tree = join(tempDir(), "other");
    await sh(root, "worktree", "add", "-q", "-b", "other", tree);
    expect(await run(createBranch(root, "made"))).toBe("Created made");
    expect(await run(switchBranch(root, "main"))).toBe("Switched to main");
    const found = await run(branches(root));
    expect(found.current).toBe("main");
    expect([...found.local].sort()).toEqual(["made", "main", "other"]);
    expect(found.elsewhere.map((held) => [held.branch, held.tree])).toEqual([["other", "other"]]);
    expect(found.default).toBeNull();
    expect((await refused(switchBranch(root, "nope"))).message).toMatch(/^git switch failed: /);
  });

  it("creates from origin's default branch", async () => {
    const origin = await repo();
    await commitAll(origin, "one");
    const clone = join(tempDir(), "clone");
    await sh(origin, "clone", "-q", origin, clone);
    expect(await run(createBranch(clone, "feature"))).toBe("Created feature from origin/main");
    const found = await run(branches(clone));
    expect([found.default, found.names.includes("main")]).toEqual(["main", true]);
  });
});
