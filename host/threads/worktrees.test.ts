import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, expect, test } from "vite-plus/test";

import { commitAll, repo, write } from "../git/test-repo.ts";
import { closeTestHosts, testHost } from "../test-host.ts";
import { createWorktrees } from "./worktrees.ts";

afterEach(closeTestHosts);

test("a session moves into a new worktree asks about files left behind and comes home", async () => {
  const h = await testHost();
  const cwd = await repo(join(h.folder, "repo"));
  write(cwd, { "a.txt": "a" });
  await commitAll(cwd, "first");
  const thread = h.add({ cwd, title: "work" });
  const trees = createWorktrees(h.host, { store: join(h.folder, "store") });
  const moved = await Effect.runPromise(trees.switch(thread.id, "fix-login", "current", false));
  expect(moved).toMatchObject({ kind: "switched", label: "fix-login" });
  if (moved.kind !== "switched") throw new Error("did not switch");
  expect(readFileSync(join(moved.folder, "a.txt"), "utf8")).toBe("a");
  expect(h.host.db.thread(thread.id)).toMatchObject({ cwd: moved.folder, worktree: moved.folder });
  expect(h.host.db.entries(thread.id)).toMatchObject([
    { WorkspaceBoundary: cwd },
    { Notice: { text: "Moved into a new worktree fix-login, on branch fix-login." } },
  ]);
  writeFileSync(join(moved.folder, "b.txt"), "b");
  expect(await Effect.runPromise(trees.switch(thread.id, "main", "main", false))).toEqual({
    kind: "uncommitted",
    files: 1,
    from: "fix-login",
  });
  expect(h.host.db.thread(thread.id)?.cwd).toBe(moved.folder);
  expect(await Effect.runPromise(trees.switch(thread.id, "main", "main", true))).toMatchObject({
    kind: "switched",
    label: "main checkout",
  });
  expect(h.host.db.thread(thread.id)?.worktree).toBe(null);
  expect(await Effect.runPromise(trees.inspect(moved.folder, cwd))).toMatchObject({ files: 1, createdByM4code: true });
  expect(await Effect.runPromise(trees.remove(moved.folder, cwd, true))).toContain("Removed worktree fix-login");
  expect(existsSync(moved.folder)).toBe(false);
});

test("a busy session keeps its folder", async () => {
  const h = await testHost();
  const thread = h.add({ status: "working" });
  const trees = createWorktrees(h.host, { store: join(h.folder, "store") });
  expect(await Effect.runPromise(trees.switch(thread.id, "", "main", true).pipe(Effect.result))).toMatchObject({
    _tag: "Failure",
    failure: { code: "conflict", message: "Wait until the session finishes, then switch." },
  });
});

test("closing keeps a merged worktree whose ignored files exist nowhere else", async () => {
  const h = await testHost();
  const cwd = await repo(join(h.folder, "repo"));
  write(cwd, { "a.txt": "a", ".gitignore": ".env*\nnode_modules/\n", ".env": "SHARED=1" });
  await commitAll(cwd, "first");
  h.host.settings.set([["remove_merged_worktrees", true]], true);
  const thread = h.add({ cwd });
  const trees = createWorktrees(h.host, { store: join(h.folder, "store") });
  const moved = await Effect.runPromise(trees.switch(thread.id, "keeps-env", "current", false));
  if (moved.kind !== "switched") throw new Error("did not switch");
  write(moved.folder, { "node_modules/a.js": "", ".env": "SHARED=1", ".env.local": "SECRET=1" });
  h.host.db.setStamp(thread.id, "closed", 1);
  await Effect.runPromise(trees.removeIfMerged(thread.id));
  expect(readFileSync(join(moved.folder, ".env.local"), "utf8")).toBe("SECRET=1");
  expect(h.host.db.entries(thread.id).at(-1)).toMatchObject({ Notice: { text: expect.stringContaining("(.env.local)") } });
  rmSync(join(moved.folder, ".env.local"));
  await Effect.runPromise(trees.removeIfMerged(thread.id));
  expect(existsSync(moved.folder)).toBe(false);
});
