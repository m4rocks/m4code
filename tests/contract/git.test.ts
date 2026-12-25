// `git.*` against real repositories, with a local bare repository as origin.

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import { refuses, type Client, type Json } from "./lib/client.ts";
import { git, Host, outsideDir } from "./lib/host.ts";

let host: Host;
let client: Client;
let outside: string;
let counter = 0;
beforeAll(async () => {
  host = await Host.start();
  client = await host.connect();
  await client.call("projects.add", { path: host.work });
  outside = outsideDir();
});

/** A repository of the project with `files` committed on `main`. */
function repo(files: Record<string, string> = { "a.txt": "one\n" }): string {
  const cwd = join(host.work, `r${++counter}`);
  mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "core.autocrlf", "false");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "first");
  return cwd;
}

/** `repo` with a bare origin that has its `main`. */
function withOrigin() {
  const cwd = repo();
  const origin = `${cwd}-origin.git`;
  git(host.work, "init", "-q", "--bare", "-b", "main", origin);
  git(cwd, "remote", "add", "origin", origin);
  git(cwd, "push", "-q", "-u", "origin", "main");
  return { cwd, origin };
}

const write = (cwd: string, name: string, text: string) => writeFileSync(join(cwd, name), text);
const subjects = (cwd: string) => git(cwd, "log", "--format=%s").trim().split("\n");
const status = (cwd: string) => git(cwd, "status", "--porcelain").split("\n").filter(Boolean).sort();

const METHODS_WITH_CWD = ["git.status", "git.diff", "git.branches", "git.pull", "git.push", "git.generateMessage", "git.commit", "git.putFile", "git.createPr", "git.switch"];
const ANY = { message: "m", push: false, path: "a", expected: null, text: null, title: "t", body: "", branch: "b", create: false };

describe("refusals every git method shares", () => {
  test("a folder outside the host is forbidden", async () => {
    for (const method of METHODS_WITH_CWD) {
      await refuses(client.call(method, { ...ANY, cwd: outside }), "forbidden", `${outside} is outside the folders this host may work in.`);
    }
  });

  test("a folder that is not there is not found", async () => {
    const cwd = join(host.work, "gone");
    for (const method of METHODS_WITH_CWD) {
      await refuses(client.call(method, { ...ANY, cwd }), "not_found", `${cwd} is not a folder.`);
    }
  });

  test("a folder that is no repository fails with git's words", async () => {
    const bare = outsideDir();
    await client.call("projects.add", { path: bare });
    await refuses(client.call("git.status", { cwd: bare }), "failed", /^git rev-parse failed: fatal: not a git repository/);
  });
});

describe("git.status", () => {
  test("a clean repository", async () => {
    const cwd = repo();
    expect(await client.call("git.status", { cwd })).toEqual({ branch: "main", upstream: null, ahead: 0, behind: 0, files: [] });
  });

  test("each change with its two letters and line counts, from a subfolder too", async () => {
    const cwd = repo({ "a.txt": "one\ntwo\n", "b.txt": "b\n", "c.txt": "c\n" });
    write(cwd, "a.txt", "one\n2\nthree\n");
    unlinkSync(join(cwd, "b.txt"));
    git(cwd, "mv", "c.txt", "d.txt");
    mkdirSync(join(cwd, "sub"));
    write(cwd, "sub/new.txt", "x\ny\nz");
    const state = await client.call("git.status", { cwd: join(cwd, "sub") });
    expect(state.files).toEqual([
      { path: "a.txt", status: " M", added: 2, removed: 1 },
      { path: "b.txt", status: " D", added: 0, removed: 1 },
      { path: "d.txt", status: "R ", added: 0, removed: 0 },
      { path: "sub/new.txt", status: "??", added: 3, removed: 0 },
    ]);
  });

  test("ahead and behind its upstream", async () => {
    const { cwd } = withOrigin();
    write(cwd, "a.txt", "two\n");
    git(cwd, "commit", "-qam", "second");
    expect(await client.call("git.status", { cwd })).toMatchObject({ upstream: "origin/main", ahead: 1, behind: 0 });
    git(cwd, "push", "-q");
    git(cwd, "reset", "-q", "--hard", "HEAD~1");
    expect(await client.call("git.status", { cwd })).toMatchObject({ ahead: 0, behind: 1 });
  });

  test("before the first commit, and on no branch", async () => {
    const empty = join(host.work, `e${++counter}`);
    mkdirSync(empty);
    git(empty, "init", "-q", "-b", "trunk");
    expect(await client.call("git.status", { cwd: empty })).toMatchObject({ branch: "trunk", files: [] });
    const cwd = repo();
    git(cwd, "checkout", "-q", "--detach");
    expect((await client.call("git.status", { cwd })).branch).toBeNull();
  });
});

describe("git.diff", () => {
  test("unstaged and staged changes carry both sides", async () => {
    const cwd = repo();
    write(cwd, "a.txt", "two\n");
    write(cwd, "n.txt", "new\n");
    expect(await client.call("git.diff", { cwd })).toEqual([
      { path: "a.txt", oldPath: null, old: "one\n", new: "two\n", binary: false },
      { path: "n.txt", oldPath: null, old: null, new: "new\n", binary: false },
    ]);
    expect(await client.call("git.diff", { cwd, staged: true })).toEqual([]);
    git(cwd, "add", "a.txt");
    expect((await client.call("git.diff", { cwd, staged: true })).map((f: Json) => f.path)).toEqual(["a.txt"]);
  });

  test("one path only", async () => {
    const cwd = repo({ "a.txt": "1\n", "b.txt": "1\n" });
    write(cwd, "a.txt", "2\n");
    write(cwd, "b.txt", "2\n");
    expect((await client.call("git.diff", { cwd, path: "./b.txt" })).map((f: Json) => f.path)).toEqual(["b.txt"]);
  });

  test("one path is that file, not a pattern", async () => {
    const cwd = repo({ "[a].txt": "1\n", "a.txt": "1\n" });
    write(cwd, "[a].txt", "2\n");
    write(cwd, "a.txt", "2\n");
    expect((await client.call("git.diff", { cwd, path: "[a].txt" })).map((f: Json) => f.path)).toEqual(["[a].txt"]);
  });

  test("a review takes the last words of a file staged and then edited again", async () => {
    const cwd = repo();
    write(cwd, "a.txt", "staged\n");
    git(cwd, "add", "a.txt");
    write(cwd, "a.txt", "edited since\n");
    expect(await client.call("git.diff", { cwd, review: true })).toEqual([{ path: "a.txt", oldPath: null, old: "one\n", new: "edited since\n", binary: false }]);
  });

  test("a review before the first commit lists staged and untracked files", async () => {
    const cwd = join(host.work, `u${++counter}`);
    mkdirSync(cwd);
    git(cwd, "init", "-q");
    write(cwd, "staged", "s\n");
    git(cwd, "add", "staged");
    write(cwd, "untracked", "u\n");
    expect((await client.call("git.diff", { cwd, review: true })).map((f: Json) => [f.path, f.old])).toEqual([["staged", null], ["untracked", null]]);
  });

  test("a binary file carries neither side", async () => {
    const cwd = repo();
    writeFileSync(join(cwd, "bin"), Buffer.from([1, 0, 2]));
    expect(await client.call("git.diff", { cwd })).toEqual([{ path: "bin", oldPath: null, old: null, new: null, binary: true }]);
  });

  test("review shows what a commit would take: the rename, the staged and the new, and leaves the index alone", async () => {
    const cwd = repo({ "a.txt": "one\n", "old.txt": "moved\n" });
    write(cwd, "a.txt", "two\n");
    git(cwd, "mv", "old.txt", "new.txt");
    write(cwd, "u.txt", "u\n");
    const before = status(cwd);
    const files = await client.call("git.diff", { cwd, review: true });
    expect(files.map((f: Json) => [f.oldPath, f.path])).toEqual([[null, "a.txt"], ["old.txt", "new.txt"], [null, "u.txt"]]);
    expect(status(cwd)).toEqual(before);
  });

  test("a path that climbs out is refused, more strictly for a review", async () => {
    const cwd = repo();
    for (const path of ["../x", "/etc/passwd", ""]) {
      await refuses(client.call("git.diff", { cwd, path }), "bad_request", /is not a path inside the folder\.$/);
    }
    // A backslash is part of a name anywhere but on Windows.
    for (const path of ["./a.txt", "sub//x", ...(process.platform === "win32" ? ["a\\b"] : [])]) {
      await refuses(client.call("git.diff", { cwd, path, review: true }), "bad_request", "Use exact file paths relative to the checkout for a review.");
    }
  });
});

describe("checkpoints", () => {
  async function threadWithTurns() {
    const cwd = repo();
    const thread = await client.chat(cwd, "one");
    write(cwd, "between.txt", "made after turn one\n");
    await client.say(thread.id, "edit it", "edited");
    await client.until("two checkpoints", () => client.states[thread.id]?.checkpoints?.length === 2);
    return { cwd, thread };
  }

  test("git.checkpointDiff shows what changed during a turn", async () => {
    const { thread } = await threadWithTurns();
    const first = await client.call("git.checkpointDiff", { threadId: thread.id, ordinal: 1 });
    expect(first.map((f: Json) => f.path)).toEqual(["between.txt"]);
    const last = await client.call("git.checkpointDiff", { threadId: thread.id, ordinal: 2 });
    expect(last).toEqual([{ path: "notes.txt", oldPath: null, old: null, new: "one\nTWO\nthree\n", binary: false }]);
  });

  test("git.checkpointFiles lists everything that differs from a checkpoint now", async () => {
    const { cwd, thread } = await threadWithTurns();
    write(cwd, "a.txt", "changed by hand\n");
    expect(await client.call("git.checkpointFiles", { threadId: thread.id, ordinal: 1 })).toEqual(["a.txt", "between.txt", "notes.txt"]);
  });

  test("an unknown thread or checkpoint is not found", async () => {
    const { thread } = await threadWithTurns();
    for (const method of ["git.checkpointDiff", "git.checkpointFiles"]) {
      await refuses(client.call(method, { threadId: "nope", ordinal: 1 }), "not_found", "No such thread.");
      await refuses(client.call(method, { threadId: thread.id, ordinal: 9 }), "not_found", "No such checkpoint.");
    }
  });
});

describe("git.commit", () => {
  test("everything that changed", async () => {
    const cwd = repo();
    write(cwd, "a.txt", "two\n");
    write(cwd, "n.txt", "n\n");
    expect(await client.call("git.commit", { cwd, message: "  Add things\n\nbody  ", push: false })).toBe("Committed: Add things");
    expect(git(cwd, "log", "-1", "--format=%B").trim()).toBe("Add things\n\nbody");
    expect(status(cwd)).toEqual([]);
  });

  test("only the paths named, leaving what else was staged", async () => {
    const cwd = repo({ "a.txt": "1\n", "b.txt": "1\n", "c.txt": "1\n" });
    for (const name of ["a.txt", "b.txt", "c.txt"]) write(cwd, name, "2\n");
    git(cwd, "add", "b.txt");
    await client.call("git.commit", { cwd, message: "only a", push: false, paths: ["a.txt"] });
    expect(status(cwd)).toEqual([" M c.txt", "M  b.txt"]);
  });

  test("a rename named by its new name takes the old one too", async () => {
    const cwd = repo();
    git(cwd, "mv", "a.txt", "z.txt");
    await client.call("git.commit", { cwd, message: "rename", push: false, paths: ["z.txt"] });
    expect(status(cwd)).toEqual([]);
    expect(git(cwd, "ls-files").trim()).toBe("z.txt");
  });

  test("a staged deletion is committed by its name", async () => {
    const cwd = repo({ "a.txt": "1\n", "b.txt": "1\n" });
    git(cwd, "rm", "-q", "a.txt");
    write(cwd, "b.txt", "2\n");
    await client.call("git.commit", { cwd, message: "drop a", push: false, paths: ["a.txt"] });
    expect(status(cwd)).toEqual([" M b.txt"]);
  });

  test("a reviewed file cannot take along what took its place as a folder", async () => {
    const cwd = repo({ p: "file\n" });
    unlinkSync(join(cwd, "p"));
    mkdirSync(join(cwd, "p"));
    write(cwd, "p/q", "inside\n");
    const reviewed = (await client.call("git.diff", { cwd, review: true })).filter((f: Json) => f.path === "p");
    await refuses(client.call("git.commit", { cwd, message: "m", push: false, paths: ["p"], reviewed }), "bad_request", "p has a change that cannot be verified from a text review.");
  });

  test("a `*` in a name is that file and not a pattern", async () => {
    const cwd = repo({ "[a].txt": "1\n", "a.txt": "1\n" });
    write(cwd, "[a].txt", "2\n");
    write(cwd, "a.txt", "2\n");
    await client.call("git.commit", { cwd, message: "literal", push: false, paths: ["[a].txt"] });
    expect(status(cwd)).toEqual([" M a.txt"]);
  });

  test("nothing to commit, and an empty list of paths", async () => {
    const cwd = repo();
    expect(await client.call("git.commit", { cwd, message: "m", push: false })).toBe("Nothing to commit");
    write(cwd, "a.txt", "2\n");
    expect(await client.call("git.commit", { cwd, message: "m", push: false, paths: [] })).toBe("Nothing to commit");
    expect(subjects(cwd)).toEqual(["first"]);
  });

  test("a blank message, or a path outside, is refused", async () => {
    const cwd = repo();
    await refuses(client.call("git.commit", { cwd, message: "  \n ", push: false }), "bad_request", "Write a commit message first.");
    await refuses(client.call("git.commit", { cwd, message: "m", push: false, paths: ["../a"] }), "bad_request", "../a is not a path inside the folder.");
  });

  test("merge conflicts are not committed", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "-b", "side");
    write(cwd, "a.txt", "side\n");
    git(cwd, "commit", "-qam", "side");
    git(cwd, "checkout", "-q", "main");
    write(cwd, "a.txt", "main\n");
    git(cwd, "commit", "-qam", "main");
    expect(() => git(cwd, "merge", "-q", "side")).toThrow();
    await refuses(client.call("git.commit", { cwd, message: "m", push: false }), "failed", "Resolve the merge conflicts first.");
  });

  test("agent credits are kept, unless attribution is off", async () => {
    const message = "Fix\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nCo-Authored-By: Ada <ada@example.com>\n🤖 Generated with [Claude Code](https://claude.com)\n\n```\nCo-Authored-By: Claude <noreply@anthropic.com>\n```";
    const cwd = repo();
    write(cwd, "a.txt", "2\n");
    await client.call("git.commit", { cwd, message, push: false });
    expect(git(cwd, "log", "-1", "--format=%B").trim()).toBe(message);
    await client.call("settings.set", { path: "disable_agent_attribution", value: true });
    try {
      write(cwd, "a.txt", "3\n");
      await client.call("git.commit", { cwd, message, push: false });
      expect(git(cwd, "log", "-1", "--format=%B").trim()).toBe("Fix\n\nCo-Authored-By: Ada <ada@example.com>\n\n```\nCo-Authored-By: Claude <noreply@anthropic.com>\n```");
    } finally {
      await client.call("settings.set", { path: "disable_agent_attribution", value: false });
    }
  });

  test("with push", async () => {
    const { cwd, origin } = withOrigin();
    write(cwd, "a.txt", "2\n");
    expect(await client.call("git.commit", { cwd, message: "pushed one", push: true })).toBe("Committed and pushed: pushed one");
    expect(subjects(origin)[0]).toBe("pushed one");
    expect(await client.call("git.commit", { cwd, message: "none", push: true })).toBe("Nothing to commit; pushed");
  });

  test("a reviewed commit takes exactly what was reviewed", async () => {
    const cwd = repo({ "a.txt": "1\n", "b.txt": "1\n" });
    write(cwd, "a.txt", "2\n");
    write(cwd, "b.txt", "2\n");
    const reviewed = (await client.call("git.diff", { cwd, review: true })).filter((f: Json) => f.path === "a.txt");
    expect(await client.call("git.commit", { cwd, message: "a", push: false, paths: ["a.txt"], reviewed })).toBe("Committed: a");
    expect(status(cwd)).toEqual([" M b.txt"]);
  });

  test("a file changed since the review stops the commit", async () => {
    const cwd = repo();
    write(cwd, "a.txt", "2\n");
    const reviewed = await client.call("git.diff", { cwd, review: true });
    write(cwd, "a.txt", "3\n");
    await refuses(client.call("git.commit", { cwd, message: "m", push: false, paths: ["a.txt"], reviewed }), "conflict", "a.txt changed since the review. Reload it before committing.");
    expect(subjects(cwd)).toEqual(["first"]);
  });

  test("reviewed paths must match, and a binary cannot be reviewed", async () => {
    const cwd = repo();
    write(cwd, "a.txt", "2\n");
    const reviewed = await client.call("git.diff", { cwd, review: true });
    const match = "The commit paths must match the reviewed files, including both names of each rename.";
    for (const paths of [undefined, [], ["a.txt", "b.txt"], ["a.txt", "a.txt"]]) {
      await refuses(client.call("git.commit", { cwd, message: "m", push: false, paths, reviewed }), "bad_request", match);
    }
    // A rename is named by both its names.
    git(cwd, "mv", "a.txt", "z.txt");
    const renamed = await client.call("git.diff", { cwd, review: true });
    for (const paths of [["z.txt"], ["a.txt"]]) {
      await refuses(client.call("git.commit", { cwd, message: "m", push: false, paths, reviewed: renamed }), "bad_request", match);
    }
    git(cwd, "mv", "z.txt", "a.txt");
    writeFileSync(join(cwd, "bin"), Buffer.from([0]));
    const all = await client.call("git.diff", { cwd, review: true });
    await refuses(client.call("git.commit", { cwd, message: "m", push: false, paths: ["a.txt", "bin"], reviewed: all }), "bad_request", "bin has a change that cannot be verified from a text review.");
  });
});

describe("git.putFile", () => {
  const stale = "This file has changed since the review was made. Reload it first.";

  test("undoes a change, and takes the undo back", async () => {
    const cwd = repo();
    write(cwd, "a.txt", "two\n");
    expect(await client.call("git.putFile", { cwd, path: "a.txt", expected: "two\n", text: "one\n" })).toBeNull();
    expect(status(cwd)).toEqual([]);
    await client.call("git.putFile", { cwd, path: "a.txt", expected: "one\n", text: "two\n" });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("two\n");
  });

  test("null is no file, on either side, and a folder that went with it comes back", async () => {
    const cwd = repo();
    await client.call("git.putFile", { cwd, path: "a.txt", expected: "one\n", text: null });
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
    await client.call("git.putFile", { cwd, path: "d/e/f.txt", expected: null, text: "back\n" });
    expect(readFileSync(join(cwd, "d", "e", "f.txt"), "utf8")).toBe("back\n");
  });

  test("keeps CRLF endings a diff showed as LF", async () => {
    const cwd = repo({ "a.txt": "x\r\ny\r\n" });
    await client.call("git.putFile", { cwd, path: "a.txt", expected: "x\ny\n", text: "x\nz\n" });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("x\r\nz\r\n");
  });

  test("refused when the file is not as expected", async () => {
    const cwd = repo();
    for (const [path, expected] of [["a.txt", "other\n"], ["a.txt", null], ["gone", "x"]] as const) {
      await refuses(client.call("git.putFile", { cwd, path, expected, text: "new\n" }), "conflict", stale);
    }
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("one\n");
  });

  test("a path outside the folder is refused", async () => {
    await refuses(client.call("git.putFile", { cwd: repo(), path: "../x", expected: null, text: "x" }), "bad_request", "../x is not a path inside the folder.");
  });
});

describe("branches, switching, push and pull", () => {
  test("git.branches lists local branches and the one out", async () => {
    const cwd = repo();
    git(cwd, "branch", "other");
    const listed = await client.call("git.branches", { cwd });
    expect(listed.current).toBe("main");
    expect(listed.local.sort()).toEqual(["main", "other"]);
    git(cwd, "checkout", "-q", "--detach");
    expect((await client.call("git.branches", { cwd })).current).toBeNull();
  });

  test("git.switch moves to a branch, or makes one", async () => {
    const cwd = repo();
    expect(await client.call("git.switch", { cwd, branch: " feature ", create: true })).toBe("Created feature");
    expect(await client.call("git.switch", { cwd, branch: "main", create: false })).toBe("Switched to main");
    expect(git(cwd, "branch", "--show-current").trim()).toBe("main");
  });

  test("git.switch with an origin starts a new branch from its default", async () => {
    const { cwd } = withOrigin();
    write(cwd, "a.txt", "local\n");
    git(cwd, "commit", "-qam", "not pushed");
    expect(await client.call("git.switch", { cwd, branch: "fresh", create: true })).toBe("Created fresh from origin/main");
    expect(subjects(cwd)).toEqual(["first"]);
  });

  test("bad branch names are refused before git runs", async () => {
    const cwd = repo();
    await refuses(client.call("git.switch", { cwd, branch: "   ", create: false }), "bad_request", "Name a branch.");
    for (const branch of ["-x", "a b", "a..b", "HEAD", "@", "x.lock", "a//b", "a~1", ".hidden"]) {
      await refuses(client.call("git.switch", { cwd, branch, create: true }), "bad_request", `“${branch}” is not a valid branch name.`);
    }
    await refuses(client.call("git.switch", { cwd, branch: "nowhere", create: false }), "failed", /nowhere/);
  });

  test("git.push sets the upstream the first time", async () => {
    const { cwd, origin } = withOrigin();
    git(cwd, "switch", "-q", "-c", "topic");
    expect(await client.call("git.push", { cwd })).toBe("Pushed topic to origin");
    expect(await client.call("git.push", { cwd })).toBe("Pushed topic");
    expect(git(origin, "branch", "--list", "topic")).toContain("topic");
    await refuses(client.call("git.push", { cwd: repo() }), "failed", /^git push failed:/);
  });

  test("git.pull fast-forwards only", async () => {
    const { cwd } = withOrigin();
    expect(await client.call("git.pull", { cwd })).toBe("main is up to date");
    write(cwd, "a.txt", "2\n");
    git(cwd, "commit", "-qam", "second");
    git(cwd, "push", "-q");
    git(cwd, "reset", "-q", "--hard", "HEAD~1");
    expect(await client.call("git.pull", { cwd })).toBe("Pulled main");
    git(cwd, "reset", "-q", "--hard", "HEAD~1");
    write(cwd, "a.txt", "diverged\n");
    git(cwd, "commit", "-qam", "diverged");
    await refuses(client.call("git.pull", { cwd }), "failed", /^git pull failed:/);
    await refuses(client.call("git.pull", { cwd: repo() }), "failed", /^git pull failed:/);
  });

  test("push and pull need a branch", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "--detach");
    for (const method of ["git.push", "git.pull"]) {
      await refuses(client.call(method, { cwd }), "failed", "This checkout is not on a branch.");
    }
  });
});

describe("git.generateMessage and git.createPr", () => {
  test("without a text generation model it is unsupported", async () => {
    await refuses(client.call("git.generateMessage", { cwd: repo() }), "unsupported", "Choose a text generation model in Settings to write commit messages.");
  });

  const model = () => client.call("settings.set", { path: "text_generation_model", value: { harness: "claude", id: "fake-default" } });

  test("the model is asked about the named files only, and its answer is the message", async () => {
    await model();
    const cwd = repo({ "a.txt": "1\n", "b.txt": "1\n" });
    // A recent subject that makes the fake agent answer with text alone, like a model that writes the message.
    git(cwd, "commit", "-q", "--allow-empty", "-m", "Task: divide the work");
    write(cwd, "a.txt", "2\n");
    write(cwd, "b.txt", "2\n");
    expect(await client.call("git.generateMessage", { cwd, paths: ["a.txt"] })).toBe('{"components":[]}');
    const asked = host.prompts().at(-1)!.prompt;
    expect(asked).toContain("Recent commit subjects:\nTask: divide the work\nfirst");
    expect(asked).toContain(" M a.txt");
    expect(asked).not.toContain("b.txt");
  });

  test("a model that reaches for a tool writes nothing", async () => {
    await model();
    const cwd = repo();
    write(cwd, "a.txt", "2\n");
    await refuses(client.call("git.generateMessage", { cwd }), "failed", "The model tried to use a tool while generating text.");
  });

  test("a pull request needs a title", async () => {
    await refuses(client.call("git.createPr", { cwd: repo(), title: "  ", body: "" }), "bad_request", "A pull request needs a title.");
  });

  test("a repository GitHub does not hold gets no pull request, and nothing is pushed", async () => {
    const { cwd, origin } = withOrigin();
    git(cwd, "switch", "-q", "-c", "topic");
    await refuses(client.call("git.createPr", { cwd, title: "T", body: "" }), "failed", /.+/);
    expect(git(origin, "branch", "--list", "topic")).toBe("");
  });
});
