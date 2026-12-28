import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { failure } from "../base/errors.ts";
import { pathKey } from "../platform/paths.ts";
import { detect } from "./info.ts";
import { commitAll, refused, repo, run, sh, tempDir, write } from "./test-repo.ts";
import { checkName, generateName } from "./worktree-names.ts";
import * as worktree from "./worktree.ts";

const store = worktree.worktreeStore(tempDir());

async function withWorktree() {
  const main = await repo(join(tempDir(), "main"));
  await commitAll(main, "one");
  const folder = worktree.folder(store, main, "fix");
  await sh(main, "worktree", "add", "-q", "-b", "worktree-fix", folder);
  return { main, folder };
}

describe("worktrees", () => {
  it("refuses to delete a folder named through its parent", async () => {
    const [one, two] = [join(store, "dots-a", "wt"), join(store, "dots-b", "wt")];
    mkdirSync(one, { recursive: true });
    mkdirSync(two, { recursive: true });
    // Two parents up is the store by name, but the folder itself is the whole store.
    const gone = `${join(store, "dots-gone")}/..`;
    expect((await refused(worktree.deleteUnlisted(store, gone))).message).toContain("worktrees folder");
    expect(existsSync(one) && existsSync(two)).toBe(true);
    expect(await run(worktree.deleteUnlisted(store, one))).toBe("Deleted the folder wt.");
    expect([existsSync(one), existsSync(two)]).toEqual([false, true]);
  });

  it("never deletes files after a failed listing", async () => {
    const folder = tempDir();
    write(folder, { "uncommitted.txt": "keep my work" });
    const deleted = worktree.deleteWorktreeWith(folder, false, 0, (args) => {
      if (args[1] === "remove") {
        expect(args).not.toContain("--force");
        return Effect.fail(failure("worktree contains modified or untracked files"));
      }
      return Effect.fail(failure("could not read repository"));
    });
    expect((await refused(deleted)).message).toContain("could not verify worktree removal");
    expect(readFileSync(join(folder, "uncommitted.txt"), "utf8")).toBe("keep my work");
  });

  it("counts only m4code's worktree folders as in its store", () => {
    const main = process.platform === "win32" ? "C:\\p" : "/p";
    const ours = worktree.folder(store, main, "fix");
    expect(worktree.inStore(store, main, ours)).toBe(true);
    for (const other of [main, `${main}-feature`, join(main, ".claude/worktrees/fix"), join(ours, "src"), join(ours, "..")]) {
      expect(worktree.inStore(store, main, other), other).toBe(false);
    }
    expect(worktree.inStore(store, `${main}q`, ours)).toBe(false);
  });

  it("names the folder of a repository as the Rust app did", () => {
    // FNV-1a of "/p", cut to its low 32 bits.
    let hash = 0xcbf29ce484222325n;
    for (const byte of Buffer.from(pathKey("/p/my repo"))) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
    const name = `my_repo-${(hash & 0xffffffffn).toString(16).padStart(8, "0")}`;
    expect(worktree.folder(store, "/p/my repo", "fix")).toBe(join(store, name, "fix"));
  });

  it("merges only with no changed files and its commits on main or its pull request merged", async () => {
    const { main, folder } = await withWorktree();
    const merged = (pull: boolean) => run(worktree.merged(main, folder, pull));
    expect(await merged(false)).toBe(true);
    await sh(folder, "commit", "-q", "--allow-empty", "-m", "work");
    expect([await merged(false), await merged(true)]).toEqual([false, true]);
    await sh(main, "merge", "-q", "--ff-only", "worktree-fix");
    expect(await merged(false)).toBe(true);
    write(folder, { ".claude/settings.local.json": "{}" });
    expect(await merged(false)).toBe(true);
    write(folder, { "new.txt": "x" });
    expect(await merged(true)).toBe(false);
    expect(await run(worktree.uncommitted(folder))).toBe(1);
    expect(await run(worktree.leftovers(folder))).toEqual({ files: 2, unpushed: 2 });
  });

  it("lists what is ignored only here", async () => {
    const { main, folder } = await withWorktree();
    write(folder, { ".gitignore": ".env*\nnode_modules/\n*.log\n" });
    await commitAll(folder, "ignore");
    write(main, { ".env.shared": "same" });
    write(folder, { ".env.shared": "same", ".env.local": "mine", "node_modules/a/x.log": "", "debug.log": "d" });
    expect(await run(worktree.ignoredOnlyHere(main, folder))).toEqual([".env.local", "debug.log"]);
  });

  it("removes a managed branch once the main checkout contains its commits", async () => {
    const { main, folder } = await withWorktree();
    await sh(folder, "commit", "-qm", "work", "--allow-empty");
    await sh(main, "merge", "-q", "--ff-only", "worktree-fix");
    await run(worktree.remove(store, main, folder, false, 0));
    expect(await sh(main, "branch", "--list", "worktree-fix")).toBe("");
  });

  it("keeps the branch of unmerged commits and needs discard for changed files", async () => {
    const { main, folder } = await withWorktree();
    await sh(folder, "commit", "-q", "--allow-empty", "-m", "work");
    write(folder, { "new.txt": "x" });
    const why = (await refused(worktree.remove(store, main, folder, false, 0))).message;
    expect(why).toMatch(/untracked|modified/);
    expect(existsSync(folder)).toBe(true);
    const message = await run(worktree.remove(store, main, folder, true, 0));
    expect(message).toContain("branch worktree-fix is kept: it has commits that are not merged.");
    expect(existsSync(folder)).toBe(false);
    await sh(main, "rev-parse", "--verify", "-q", "worktree-fix");
  });

  it("never removes the main checkout or unlisted folders, and keeps an external worktree's branch", async () => {
    const { main } = await withWorktree();
    expect((await refused(worktree.remove(store, main, main, true, 0))).message).toBe("Cannot remove the main checkout.");
    const other = tempDir();
    expect((await refused(worktree.remove(store, main, other, true, 0))).message).toContain("not a linked worktree");
    expect(existsSync(other)).toBe(true);
    const external = join(tempDir(), "ext-wt");
    await sh(main, "worktree", "add", "-q", "-b", "ext-branch", external);
    expect(worktree.createdByM4code(store, main, external)).toBe(false);
    expect(await run(worktree.remove(store, main, external, false, 0))).toBe("Removed worktree ext-wt. The branch ext-branch is kept.");
    expect(existsSync(external)).toBe(false);
    await sh(main, "rev-parse", "--verify", "-q", "ext-branch");
  });

  it("deletes only folders in the data folder that git does not list", async () => {
    const { main, folder } = await withWorktree();
    expect((await refused(worktree.deleteUnlisted(store, main))).message).toContain("not in m4code's worktrees folder");
    expect(existsSync(main)).toBe(true);
    await run(worktree.deleteUnlisted(store, folder));
    expect(existsSync(folder)).toBe(false);
  });

  it("leaves someone else's lock for git to refuse", async () => {
    const { main, folder } = await withWorktree();
    await sh(main, "worktree", "lock", "--reason", "on a usb stick", folder);
    expect((await refused(worktree.remove(store, main, folder, true, 0))).message).toContain("locked");
    expect(existsSync(folder)).toBe(true);
  });

  it("keeps a running Claude session's worktree and unlocks an ended one", async () => {
    const { main, folder } = await withWorktree();
    const lock = (pid: number) => sh(main, "worktree", "lock", "--reason", `claude session x (pid ${pid})`, folder);
    await lock(process.pid);
    expect((await refused(worktree.remove(store, main, folder, false, 0))).message).toBe(
      `A Claude session is still running in fix (claude session x (pid ${process.pid})).`,
    );
    await sh(main, "worktree", "unlock", folder);
    await lock(999_999_999);
    await run(worktree.remove(store, main, folder, false, 0));
    expect(existsSync(folder)).toBe(false);
    expect([worktree.lockPid("claude session a (pid 12)"), worktree.lockPid("claude session a")]).toEqual([12, null]);
  });

  it("makes, finds and resolves worktrees", async () => {
    const { main } = await withWorktree();
    const made = worktree.folder(store, main, "calm-fox");
    await run(worktree.add(main, made, "main"));
    expect(worktree.createdByM4code(store, main, made)).toBe(true);
    const info = (await run(detect(main)))!;
    expect(worktree.label(info, main)).toBe("main checkout");
    expect(worktree.label(info, made)).toBe("calm-fox");
    expect(worktree.folders(info).map((f) => pathKey(f))).toEqual([main, made, worktree.folder(store, main, "fix")].map(pathKey));
    const target = (wanted: string, cwd = main) => worktree.resolveTarget(store, info, cwd, wanted);
    expect(await run(target(" calm-fox "))).toEqual({ folder: made, new: false });
    expect(await run(target("MAIN", made))).toEqual({ folder: main, new: false });
    expect(await run(target("fresh"))).toEqual({ folder: worktree.folder(store, main, "fresh"), new: true });
    expect((await refused(target("main"))).message).toBe("This session is already in that worktree.");
    await sh(main, "branch", "taken");
    expect((await refused(target("taken"))).message).toBe("A branch called taken already exists. Pick another name.");
    expect(worktree.nameTaken(store, main)("taken")).toBe(true);
    expect(worktree.nameTaken(store, main)("calm-fox")).toBe(true);
    expect(worktree.nameTaken(store, main)("unused")).toBe(false);
    const found = await run(worktree.stored(store));
    expect(found.filter((s) => s.mainCheckout !== null && pathKey(s.mainCheckout) === pathKey(main)).map((s) => s.folder)).toContain(made);
  });

  it("checks names and picks free ones", () => {
    expect(checkName("")).toBe("Give the worktree a name.");
    for (const bad of ["-x", "a b", "a.b", "é"]) expect(checkName(bad), bad).toContain("Use letters, digits");
    expect(checkName("a_b-1")).toBeNull();
    expect(generateName(0n, () => false)).toBe("bright-badger");
    expect(generateName(17n, () => false)).toBe("calm-crane");
    expect(generateName(0n, (name) => name === "bright-badger")).toBe("bright-crane");
    expect(generateName(255n, () => true)).toBe("worktree-255");
  });
});
