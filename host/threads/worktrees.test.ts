import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";

import { commitAll, repo, sh, write } from "../git/test-repo.ts";
import { closeTestHosts, testHost } from "../test-host.ts";
import { newMessage } from "./create.ts";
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

test("the model's delete_worktree keeps the main checkout, its own folder and anything uncommitted", async () => {
  const h = await testHost();
  const cwd = await repo(join(h.folder, "repo"));
  write(cwd, { "a.txt": "a", ".gitignore": ".env*\n" });
  await commitAll(cwd, "first");
  const thread = h.add({ cwd, title: "work" });
  const trees = createWorktrees(h.host, { store: join(h.folder, "store") });
  const moved = await Effect.runPromise(trees.switch(thread.id, "fix", "current", false));
  if (moved.kind !== "switched") throw new Error("did not switch");
  await Effect.runPromise(trees.switch(thread.id, "main", "main", true));
  const no = (wanted: string, discard = false, id = thread.id) =>
    Effect.runPromise(Effect.flip(trees.deleteNamed(id, wanted, discard))).then((error) => error.message);
  expect(await no("main")).toContain("The main checkout cannot be deleted");
  expect(await no(cwd)).toContain("The main checkout cannot be deleted");
  expect(await no("repo")).toContain("The main checkout cannot be deleted");
  expect(await no("nope")).toContain("No worktree called “nope”");
  const inside = h.add({ cwd: moved.folder });
  expect(await no("fix", false, inside.id)).toContain("This session is in that worktree");
  // Main by its path, asked from another worktree, not just by the name "main" from the main checkout itself.
  expect(await no(cwd, false, inside.id)).toContain("The main checkout cannot be deleted");
  write(moved.folder, { "b.txt": "b" });
  expect(await no("fix")).toContain("1 uncommitted file");
  rmSync(join(moved.folder, "b.txt"));
  write(moved.folder, { ".env.local": "SECRET=1" });
  expect(await no("fix")).toContain("ignored files that exist nowhere else (.env.local)");
  expect(await Effect.runPromise(trees.deleteNamed(thread.id, "fix", true))).toContain("Removed worktree fix");
  expect(existsSync(moved.folder)).toBe(false);
  // The threads that were in it now point at the main checkout.
  expect(h.host.db.thread(inside.id)?.cwd).toBe(cwd);
});

test("the model's delete_worktree refuses a name two worktrees share, and takes a full path", async () => {
  const h = await testHost();
  const cwd = await repo(join(h.folder, "repo"));
  write(cwd, { "a.txt": "a" });
  await commitAll(cwd, "first");
  const thread = h.add({ cwd });
  const trees = createWorktrees(h.host, { store: join(h.folder, "store") });
  const first = join(h.folder, "one", "fix");
  const second = join(h.folder, "two", "fix");
  mkdirSync(dirname(first), { recursive: true });
  mkdirSync(dirname(second), { recursive: true });
  await sh(cwd, "worktree", "add", "-b", "fix-one", first);
  await sh(cwd, "worktree", "add", "-b", "fix-two", second);
  const ambiguous = await Effect.runPromise(Effect.flip(trees.deleteNamed(thread.id, "fix", false))).then((e) => e.message);
  expect(ambiguous).toContain("More than one worktree is called “fix”");
  expect(existsSync(first)).toBe(true);
  expect(existsSync(second)).toBe(true);
  expect(await Effect.runPromise(trees.deleteNamed(thread.id, first, false))).toContain("Removed worktree fix");
  expect(existsSync(first)).toBe(false);
  expect(existsSync(second)).toBe(true);
});

test("the model's delete_worktree refuses a detached HEAD whose commits are on no branch", async () => {
  const h = await testHost();
  const cwd = await repo(join(h.folder, "repo"));
  write(cwd, { "a.txt": "a" });
  await commitAll(cwd, "first");
  const thread = h.add({ cwd });
  const trees = createWorktrees(h.host, { store: join(h.folder, "store") });
  const folder = join(h.folder, "detached");
  await sh(cwd, "worktree", "add", "--detach", folder);
  write(folder, { "b.txt": "b" });
  await commitAll(folder, "second");
  const no = (discard: boolean) =>
    Effect.runPromise(Effect.flip(trees.deleteNamed(thread.id, "detached", discard))).then((error) => error.message);
  expect(await no(false)).toContain("1 commit on no branch");
  // `discard` covers files, not commits.
  expect(await no(true)).toContain("1 commit on no branch");
  await sh(folder, "branch", "kept");
  expect(await Effect.runPromise(trees.deleteNamed(thread.id, "detached", false))).toContain("Removed worktree detached");
});

test("the model's delete_worktree refuses a worktree holding another one", async () => {
  const h = await testHost();
  const cwd = await repo(join(h.folder, "repo"));
  write(cwd, { "a.txt": "a" });
  await commitAll(cwd, "first");
  const thread = h.add({ cwd });
  const trees = createWorktrees(h.host, { store: join(h.folder, "store") });
  const outer = join(h.folder, "outer");
  const inner = join(outer, "inner");
  await sh(cwd, "worktree", "add", "-b", "outer", outer);
  await sh(cwd, "worktree", "add", "-b", "inner", inner);
  const message = await Effect.runPromise(Effect.flip(trees.deleteNamed(thread.id, "outer", false))).then(
    (error) => error.message,
  );
  expect(message).toContain("holds another worktree");
  expect(existsSync(inner)).toBe(true);
  expect(await Effect.runPromise(trees.deleteNamed(thread.id, "inner", false))).toContain("Removed worktree inner");
  expect(await Effect.runPromise(trees.deleteNamed(thread.id, "outer", false))).toContain("Removed worktree outer");
});

test("the model's delete_worktree deletes an orphan worktree, whose unborn HEAD strands no commits", async () => {
  const h = await testHost();
  const cwd = await repo(join(h.folder, "repo"));
  write(cwd, { "a.txt": "a" });
  await commitAll(cwd, "first");
  const thread = h.add({ cwd });
  const trees = createWorktrees(h.host, { store: join(h.folder, "store") });
  const folder = join(h.folder, "orphan");
  await sh(cwd, "worktree", "add", "--orphan", "-b", "orphan", folder);
  expect(await Effect.runPromise(trees.deleteNamed(thread.id, "orphan", false))).toContain("Removed worktree orphan");
  expect(existsSync(folder)).toBe(false);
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

test("an agent whose own tools moved it on starts again once the folder it was started in is gone", async () => {
  const folders: { main: string } = { main: "" };
  const h = await testHost({
    adapters: { claude: { worktree: { canResume: () => Effect.succeed(true), followed: () => Effect.succeed(folders.main) } } },
    extensions: {
      workspace: {
        checkpoint: () => Effect.succeed(null),
        mainCheckout: () => Effect.succeed(folders.main),
        isSameFolder: (a, b) => a === b,
        cancelChecks: () => undefined,
      },
    },
  });
  folders.main = join(h.folder, "main");
  const started = join(h.folder, "wt");
  for (const folder of [folders.main, started]) mkdirSync(folder);
  const thread = h.add({ cwd: started, worktree: started });
  const say = async (words: string, agent: number, prompt = 0) => {
    h.host.sessions.deliver(thread.id, newMessage(words), false);
    await vi.waitFor(() => expect(h.agents[agent]?.prompts).toHaveLength(prompt + 1), { timeout: 20_000 });
    return h.agents[agent]!;
  };
  const first = await say("leave the worktree", 0);
  first.emit({
    type: "update",
    sessionId: "s1",
    update: { sessionUpdate: "tool_call", toolCallId: "t", title: "ExitWorktree", kind: "other", status: "completed" },
  });
  first.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(h.host.db.thread(thread.id)).toMatchObject({ cwd: folders.main, status: "idle" }), { timeout: 20_000 });
  // While it stands, the process carries on where it is.
  (await say("carry on", 0, 1)).prompts[1]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(h.host.db.thread(thread.id)?.status).toBe("idle"), { timeout: 20_000 });
  rmSync(started, { recursive: true });
  const second = await say("run the tests", 1);
  expect(first.terminated).toBe(true);
  expect(second.others.find((asked) => asked.method === "session/load")?.params).toMatchObject({ cwd: folders.main });
  expect(second.promptText(0)).toContain("run the tests");
  second.prompts[0]!.answer({ stopReason: "end_turn" });
});
