// `worktrees.*`, sessions that start in a worktree, and the worktree store in the data folder.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import { refuses, type Client, type Json } from "./lib/client.ts";
import { git, Host, outsideDir } from "./lib/host.ts";

let host: Host;
let client: Client;
let counter = 0;
beforeAll(async () => {
  host = await Host.start();
  client = await host.connect();
  await client.call("projects.add", { path: host.work });
});

function repo(commit = true): string {
  const cwd = join(host.work, `r${++counter}`);
  mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main");
  if (commit) {
    writeFileSync(join(cwd, "a.txt"), "one\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "first");
  }
  return cwd;
}

const switchTo = (threadId: string, worktree: string, extra: Json = {}) =>
  client.call("worktrees.switch", { threadId, worktree, base: "current", force: false, ...extra });
let turn = 0;
/** A switched session restarts its agent and reads busy meanwhile: a turn of its own says that is over. */
const settled = (threadId: string) => client.say(threadId, `settled ${++turn}`);
/** A folder of its own project that no repository holds. */
async function plainFolder() {
  const path = outsideDir();
  await client.call("projects.add", { path });
  return path;
}
const list = (cwd: string) => client.call("worktrees.list", { cwd });
const stored = (folder: string) => folder.startsWith(join(host.data, "worktrees"));

describe("worktrees.list", () => {
  test("the main checkout first, with its sessions and a suggested name", async () => {
    const cwd = repo();
    const thread = await client.chat(cwd);
    const found = await list(cwd);
    expect(found.mainCheckout).toBe(cwd);
    expect(found.worktrees).toEqual([{
      folder: cwd, label: "main checkout", branch: "main", main: true, current: true, missing: false, createdByM4code: false,
      sessions: [{ id: thread.id, title: "hello", status: "idle" }],
    }]);
    expect(found.cannotCreate ?? null).toBeNull();
    expect(found.suggestedName).toMatch(/^[a-z]+-[a-z]+$/);
  });

  test("a worktree made by hand, and one whose folder is gone", async () => {
    const cwd = repo();
    const other = `${cwd}-by-hand`;
    git(cwd, "worktree", "add", "-q", "-b", "hand", other);
    let found = await list(other);
    expect(found.worktrees.map((w: Json) => [w.label, w.branch, w.main, w.current, w.missing, w.createdByM4code])).toEqual([
      ["main checkout", "main", true, false, false, false],
      [basename(other), "hand", false, true, false, false],
    ]);
    rmSync(other, { recursive: true, force: true });
    found = await list(cwd);
    expect(found.worktrees[1]).toMatchObject({ missing: true, branch: null, label: basename(other) });
  });

  test("a repository with no commit cannot make one", async () => {
    expect((await list(repo(false))).cannotCreate).toBe("A worktree can't be made: the project has no commits yet.");
  });

  test("refusals: no repository, outside the host", async () => {
    const plain = await plainFolder();
    await refuses(list(plain), "failed", `${plain} is not in a git repository.`);
    const outside = outsideDir();
    await refuses(list(outside), "forbidden", `${outside} is outside the folders this host may work in.`);
  });
});

describe("sessions that start in a worktree", () => {
  test("`worktree: true` gives the session a branch and folder of its own in the data folder", async () => {
    const cwd = repo();
    const thread = await client.chat(cwd, "hello", { worktree: true });
    expect(stored(thread.cwd)).toBe(true);
    expect(thread.worktree).toBe(thread.cwd);
    expect(basename(thread.cwd)).toBe(`m4code-${basename(thread.cwd).slice(7)}`);
    expect(git(thread.cwd, "branch", "--show-current").trim()).toBe(`m4code/${basename(thread.cwd).slice(7)}`);
  });

  test("`worktreeName` makes a named one, then starts the next session in it", async () => {
    const cwd = repo();
    const first = await client.chat(cwd, "hello", { worktreeName: "my-tree" });
    expect(basename(first.cwd)).toBe("my-tree");
    const second = await client.chat(cwd, "hello", { worktreeName: "my-tree" });
    expect(second.cwd).toBe(first.cwd);
    expect(second.projectId).toBe(first.projectId);
  });

  test("`worktreeName: main` stays in the main checkout", async () => {
    const cwd = repo();
    const thread = await client.chat(cwd, "hello", { worktreeName: "Main" });
    expect(thread.cwd).toBe(cwd);
    expect(thread.worktree).toBeNull();
  });

  test("a repository without commits, or no repository, is refused", async () => {
    const create = (cwd: string, extra: Json) => client.call("threads.create", { cwd, harness: "claude", attachments: [], side: false, worktree: false, ...extra });
    await refuses(create(repo(false), { worktree: true }), "failed", "A worktree can't be made: the folder has no commits yet.");
    const plain = await plainFolder();
    await refuses(create(plain, { worktree: true }), "failed", `${plain} is not in a git repository, so it cannot have a worktree.`);
  });
});

describe("worktrees.switch", () => {
  test("to a new named worktree: the session moves, says so, and keeps its conversation", async () => {
    const cwd = repo();
    const thread = await client.chat(cwd);
    const done = await switchTo(thread.id, "feature_1");
    expect(done).toMatchObject({ label: "feature_1" });
    expect(stored(done.folder)).toBe(true);
    await client.until("the row", () => client.threads[thread.id].cwd === done.folder && client.threads[thread.id].worktree === done.folder);
    await client.until("the notice", () => client.text(thread.id).includes("Moved into a new worktree feature_1, on branch feature_1."));
    expect(client.entries[thread.id].some((e) => "WorkspaceBoundary" in e)).toBe(true);
    await client.say(thread.id, "in the new folder");
    expect((await list(cwd)).worktrees[1]).toMatchObject({ createdByM4code: true, sessions: [{ id: thread.id }] });
  });

  test("back to main, and into a listed folder", async () => {
    const cwd = repo();
    const thread = await client.chat(cwd);
    const done = await switchTo(thread.id, "");
    expect(basename(done.folder)).toMatch(/^[a-z]+-[a-z]+/);
    await settled(thread.id);
    const back = await switchTo(thread.id, "main");
    expect(back).toMatchObject({ folder: cwd, label: "main checkout" });
    await client.until("the way back", () => client.text(thread.id).includes(`Moved from ${basename(done.folder)} back to the main checkout.`));
    await client.until("the row", () => client.threads[thread.id].worktree === null);
    await settled(thread.id);
    const again = await switchTo(thread.id, done.folder);
    expect(again.folder).toBe(done.folder);
  });

  test("uncommitted files hold it back until forced", async () => {
    const cwd = repo();
    const thread = await client.chat(cwd);
    writeFileSync(join(cwd, "dirty"), "");
    expect(await switchTo(thread.id, "clean-tree")).toMatchObject({ files: 1, from: "main checkout" });
    expect(client.threads[thread.id].cwd).toBe(cwd);
    expect((await list(cwd)).worktrees).toHaveLength(1);
    expect((await switchTo(thread.id, "clean-tree", { force: true })).label).toBe("clean-tree");
  });

  test("refused while the session is busy", async () => {
    const thread = await client.chat(repo());
    await client.busy(thread.id);
    await refuses(switchTo(thread.id, "later"), "conflict", "Wait until the session finishes, then switch.");
    await client.release(thread.id);
  });

  test("refusals: unknown thread, the same folder, a bad name, a branch's name", async () => {
    const cwd = repo();
    git(cwd, "branch", "taken");
    const thread = await client.chat(cwd);
    await refuses(switchTo("nope", "x"), "not_found", "No such thread.");
    await refuses(switchTo(thread.id, "main"), "failed", "This session is already in that worktree.");
    await refuses(switchTo(thread.id, "a b"), "failed", "Use letters, digits, - and _ in a worktree name, and don't start with -.");
    await refuses(switchTo(thread.id, "-x"), "failed", "Use letters, digits, - and _ in a worktree name, and don't start with -.");
    await refuses(switchTo(thread.id, "taken"), "failed", /taken/);
  });

  test("a session outside a repository has none", async () => {
    const plain = await plainFolder();
    const thread = await client.chat(plain);
    await refuses(switchTo(thread.id, "x"), "failed", "This session's folder is not in a git repository, so it has no worktrees.");
  });
});

describe("leftovers and removal", () => {
  async function tree() {
    const cwd = repo();
    const thread = await client.chat(cwd);
    const { folder } = await switchTo(thread.id, "gone-soon");
    await settled(thread.id);
    return { cwd, thread, folder };
  }
  const inspect = (folder: string, mainCheckout?: string) => client.call("worktrees.inspect", { folder, mainCheckout });
  const removeIt = (folder: string, discard = false) => client.call("worktrees.remove", { folder, discard });

  test("inspect says what removal would throw away", async () => {
    const { cwd, folder } = await tree();
    writeFileSync(join(folder, "new"), "");
    const found = await inspect(folder, cwd);
    // Without a remote, every commit is one no remote has.
    expect(found).toEqual({ folder, files: 1, unpushed: 1, createdByM4code: true, running: null });
    writeFileSync(join(folder, "a.txt"), "2\n");
    git(folder, "commit", "-qam", "local only");
    expect(await inspect(folder)).toMatchObject({ files: 1, unpushed: 2 });
  });

  test("changed files hold removal back until discard", async () => {
    const { cwd, folder } = await tree();
    writeFileSync(join(folder, "new"), "");
    await refuses(removeIt(folder), "failed", /.+/);
    expect(existsSync(folder)).toBe(true);
    await removeIt(folder, true);
    expect(existsSync(folder)).toBe(false);
    expect((await list(cwd)).worktrees).toHaveLength(1);
  });

  test("sessions that were there move to the main checkout", async () => {
    const { cwd, thread, folder } = await tree();
    const message = await removeIt(folder);
    expect(typeof message).toBe("string");
    await client.until("the move", () => client.threads[thread.id].cwd === cwd && client.threads[thread.id].worktree === null);
    await client.say(thread.id, "still here");
  });

  test("refused while a session works in it, and inspect names the session", async () => {
    const { thread, folder } = await tree();
    await client.busy(thread.id);
    expect((await inspect(folder)).running).toMatchObject({ id: thread.id, status: "needsYou" });
    await refuses(removeIt(folder, true), "conflict", `“${client.threads[thread.id].title}” is in gone-soon. Switch it to another worktree, or stop it, first.`);
    expect(existsSync(folder)).toBe(true);
    await client.release(thread.id);
    await client.replied(thread.id, "wrote it");
  });

  test("a worktree whose folder is already gone leaves git's list", async () => {
    const { cwd, thread, folder } = await tree();
    // Its agent lets go of the folder before it can be deleted by hand.
    await switchTo(thread.id, "main");
    await settled(thread.id);
    rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    expect(await client.call("worktrees.remove", { folder, mainCheckout: cwd, discard: false })).toBe("Removed the missing worktree gone-soon.");
    expect((await list(cwd)).worktrees).toHaveLength(1);
  });

  test("closing a session removes its merged worktree", async () => {
    const { thread, folder } = await tree();
    await client.call("threads.triage", { id: thread.id, action: "close" });
    await client.until("the move", () => client.threads[thread.id].worktree === null);
    expect(existsSync(folder)).toBe(false);
  });

  test("outside the host is refused", async () => {
    const outside = outsideDir();
    for (const method of ["worktrees.inspect", "worktrees.remove", "worktrees.deleteUnlisted"]) {
      await refuses(client.call(method, { folder: outside, discard: true }), "forbidden", `${outside} is outside the folders this host may work in.`);
    }
    expect(existsSync(outside)).toBe(true);
  });
});

describe("the worktree store", () => {
  test("worktrees.stored lists the data folder's worktrees with their sessions", async () => {
    const cwd = repo();
    const thread = await client.chat(cwd, "hello", { worktreeName: "kept-here" });
    const found = (await client.call("worktrees.stored")).find((w: Json) => w.folder === thread.cwd);
    expect(found).toEqual({ folder: thread.cwd, name: "kept-here", mainCheckout: cwd.replaceAll("\\", "/"), branch: "kept-here", sessions: [{ id: thread.id, title: "hello", status: "idle" }] });
  });

  test("worktrees.deleteUnlisted deletes only a folder of the store", async () => {
    const leftover = join(host.data, "worktrees", "some-repo", "leftover");
    mkdirSync(leftover, { recursive: true });
    writeFileSync(join(leftover, "f"), "");
    expect(await client.call("worktrees.deleteUnlisted", { folder: leftover })).toBe("Deleted the folder leftover.");
    expect(existsSync(leftover)).toBe(false);
    for (const folder of [host.work, join(host.data, "worktrees", "some-repo"), `${join(host.data, "worktrees", "some-repo")}/..`]) {
      await refuses(client.call("worktrees.deleteUnlisted", { folder }), "failed", /is not in m4code's worktrees folder, so m4code leaves it alone\.$/);
    }
    expect(existsSync(host.work)).toBe(true);
  });
});
