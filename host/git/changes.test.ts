import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import type { Access } from "../files/access.ts";
import { isSameOrUnder } from "../platform/paths.ts";
import * as changes from "./changes.ts";
import { diffFiles } from "./diff.ts";
import { cleaned, generateMessage, messagePrompt, shortened, withoutAgentCredits } from "./message.ts";
import { checkDiffPath, relative } from "./paths.ts";
import { checkReview, checkReviewPaths, reviewDiff } from "./review.ts";
import { commitAll, refused, repo, run, sh, tempDir, write } from "./test-repo.ts";
import { worktreeStore } from "./worktree.ts";

const committed = async (files: Record<string, string>) => {
  const root = await repo();
  write(root, files);
  await commitAll(root, "base");
  return root;
};
const accessTo = (root: string): Access => ({ allows: (path) => isSameOrUnder(path, root), roots: () => [root] });
const porcelain = (root: string) => sh(root, "status", "--porcelain");
const read = (path: string) => readFileSync(path, "utf8");

describe("commits", () => {
  it("takes staged deletions and whole renames of a commit by shown name", async () => {
    const root = await committed({ "gone.txt": "gone.txt\n", "old.txt": "old.txt\n", "other.txt": "other.txt\n" });
    await sh(root, "rm", "-q", "gone.txt");
    await sh(root, "mv", "old.txt", "new.txt");
    await sh(root, "mv", "other.txt", "kept.txt");
    await run(changes.commitChanges(root, "Chosen", false, ["gone.txt", "new.txt"], false));
    expect(await sh(root, "show", "--format=", "--name-status", "HEAD")).toBe("D\tgone.txt\nR100\told.txt\tnew.txt\n");
    expect(await porcelain(root)).toBe("R  other.txt -> kept.txt\n");
  });

  it("leaves the files it was not asked for as they were", async () => {
    const root = await committed({ "a.txt": "one\n", "b.txt": "one\n", "gone.txt": "one\n" });
    write(root, { "a.txt": "two\n", "b.txt": "two\n", "new.txt": "new\n" });
    rmSync(join(root, "gone.txt"));
    await sh(root, "add", "b.txt");
    const paths = ["a.txt", "gone.txt", "new.txt"];
    const prompt = await run(messagePrompt(root, paths));
    expect(prompt).toContain("Recent commit subjects:\nbase\n\n\nChanged files:\n");
    expect(prompt.includes("a.txt") && prompt.includes("new.txt") && !prompt.includes("b.txt")).toBe(true);
    expect(await run(changes.commitChanges(root, "Chosen\n\nbody", false, paths, false))).toBe("Committed: Chosen");
    expect(await sh(root, "show", "--name-only", "--format=", "HEAD")).toBe("a.txt\ngone.txt\nnew.txt\n");
    // Staged before and not chosen: still staged, not committed.
    expect(await porcelain(root)).toBe("M  b.txt\n");
    expect(await run(changes.commitChanges(root, "None", false, [], false))).toBe("Nothing to commit");
    expect(await run(changes.commitChanges(root, "Rest", false, null, false))).toBe("Committed: Rest");
    expect(await porcelain(root)).toBe("");
  });

  it("takes a folder by its name", async () => {
    const root = await committed({});
    write(root, { "dir/a": "a", "dir/b": "b", "other": "o" });
    await run(changes.commitChanges(root, "Folder", false, ["dir"], false));
    expect(await porcelain(root)).toBe("?? other\n");
  });

  it("will not commit conflict markers", async () => {
    const root = await committed({ "a.txt": "one\n" });
    await sh(root, "switch", "-qc", "side");
    write(root, { "a.txt": "side\n" });
    await commitAll(root, "side");
    await sh(root, "switch", "-q", "main");
    write(root, { "a.txt": "main\n" });
    await commitAll(root, "main");
    await sh(root, "merge", "side").catch(() => undefined);
    expect((await refused(changes.commitChanges(root, "m", false, null, false))).message).toBe("Resolve the merge conflicts first.");
  });

  it("pushes, pulls and says when there is nothing new", async () => {
    const origin = tempDir();
    await sh(origin, "init", "-q", "--bare", "-b", "main");
    const root = await committed({ "a.txt": "a" });
    await sh(root, "remote", "add", "origin", origin);
    expect(await run(changes.push(root))).toBe("Pushed main to origin");
    expect(await run(changes.push(root))).toBe("Pushed main");
    expect(await run(changes.pull(root))).toBe("main is up to date");
    write(root, { "b.txt": "b" });
    expect(await run(changes.commitChanges(root, "Two", true, null, false))).toBe("Committed and pushed: Two");
    expect(await run(changes.commitChanges(root, "None", true, null, false))).toBe("Nothing to commit; pushed");
    await sh(root, "reset", "-q", "--hard", "HEAD~1");
    expect(await run(changes.pull(root))).toBe("Pulled main");
    await sh(root, "checkout", "-q", "--detach");
    expect((await refused(changes.pull(root))).message).toBe("This checkout is not on a branch.");
  });

  it("checks a request before looking at the folder", async () => {
    const request = { message: "  ", paths: null, reviewed: null };
    expect(await refused(changes.prepareCommit(request, false))).toMatchObject({ code: "bad_request", message: "Write a commit message first." });
    const credited = { message: "Fix\n\nGenerated by Codex\n", paths: ["./a/"], reviewed: null };
    expect(await run(changes.prepareCommit(credited, true))).toEqual({ message: "Fix", paths: ["a"], reviewed: null });
    expect((await run(changes.prepareCommit(credited, false))).message).toBe("Fix\n\nGenerated by Codex");
    for (const name of ["--orphan=x", "--discard-changes", "-f"]) {
      expect((await refused(changes.checkSwitchName(name))).code, name).toBe("bad_request");
    }
    expect((await refused(changes.checkSwitchName(" "))).message).toBe("Name a branch.");
    expect(await run(changes.checkSwitchName(" main "))).toBe("main");
  });

  it("keeps paths inside the folder they are in", async () => {
    expect(await run(relative("src/a.rs"))).toBe("src/a.rs");
    expect(await run(relative("./src/"))).toBe("src");
    for (const outside of ["../a", "src/../../a", "/etc/passwd", "", "  "]) {
      expect((await refused(relative(outside))).message, outside).toContain("is not a path inside the folder.");
    }
    expect(await run(checkDiffPath(" a ", true))).toBe(" a ");
    for (const inexact of ["./a", "a//b", "a/", "../a", "a\0"]) {
      expect((await refused(checkDiffPath(inexact, true))).code, inexact).toBe("bad_request");
    }
  });

  it("gives sessions made together different worktree names", () => {
    const a = changes.shortId("01a29953-7f58-74c9-b6b0-d301232fbc60");
    expect(a).toBe("01a29953-232fbc60");
    expect(changes.shortId("01a29953-7f81-74bf-8a6f-06cad2fea81e")).not.toBe(a);
    expect([changes.shortId("abc"), changes.shortId("--")]).toEqual(["abc", "session"]);
  });

  it("makes a session's worktree once", async () => {
    const root = await committed({});
    const store = worktreeStore(tempDir());
    const made = await run(changes.createSessionWorktree(store, root, "abc"));
    expect(await run(changes.createSessionWorktree(store, root, "abc"))).toBe(made);
    expect(await sh(made, "branch", "--show-current")).toBe("m4code/abc\n");
    const empty = await repo();
    expect((await refused(changes.createSessionWorktree(store, empty, "abc"))).message).toMatch(/has no commits yet\.$/);
    expect((await refused(changes.createSessionWorktree(store, tempDir(), "abc"))).message).toContain("is not in a git repository");
  });
});

describe("messages", () => {
  it("leaves human coauthors and code examples alone", () => {
    const keep = "Fix login\n\n~~~text\nGenerated by Codex\n~~~\nCo-authored-by: Alex <noreply@github.com>";
    const input = `${keep}\nCo-Authored-By: Claude Opus <noreply@anthropic.com>\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nGenerated by OpenCode\nGenerated by Antigravity\nCo-Authored-By: Mistral Vibe <vibe@mistral.ai>\nGenerated by Mistral Vibe`;
    expect(withoutAgentCredits(input)).toBe(keep);
    expect(withoutAgentCredits("Generated by the build.\r\n")).toBe("Generated by the build.\r\n");
    expect(withoutAgentCredits("x\nCo-authored-by: a <1+copilot@users.noreply.github.com>")).toBe("x");
  });

  it("takes the fence off a reply and cuts a long change on a character", () => {
    expect(cleaned("```text\nFix\n```")).toBe("Fix");
    expect(cleaned("```")).toBeNull();
    expect(shortened("é".repeat(30_000))).toBe("é".repeat(20_000));
    expect(shortened(`a${"é".repeat(30_000)}`)).toBe(`a${"é".repeat(19_999)}`);
  });

  it("asks the model and refuses without one", async () => {
    const root = await committed({ "a": "a" });
    write(root, { "a": "b" });
    const ask = (complete: Parameters<typeof generateMessage>[0]["complete"]) =>
      generateMessage({ cwd: root, paths: null, stripCredits: true, complete });
    expect((await refused(ask(null))).code).toBe("unsupported");
    const { Effect } = await import("effect");
    expect(await run(ask(() => Effect.succeed("```\nChange a\n```\nGenerated by Codex")))).toBe("Change a");
    expect((await refused(ask(() => Effect.succeed(" ")))).message).toBe("The model wrote no commit message.");
  });
});

describe("review", () => {
  it("combines staged and unstaged edits and rejects stale sides", async () => {
    const work = await committed({ "a.txt": "base\n" });
    const file = join(work, "a.txt");
    write(work, { "a.txt": "base\nstaged\n" });
    await sh(work, "add", "a.txt");
    write(work, { "a.txt": "base\nstaged\nunstaged\n", "other.txt": "leave this alone\n" });
    await sh(work, "add", "other.txt");
    const objects = await sh(work, "count-objects");
    const reviewed = await run(diffFiles({ cwd: work, only: "a.txt", staged: false, review: true }));
    expect(reviewed).toEqual([{ path: "a.txt", oldPath: null, old: "base\n", new: "base\nstaged\nunstaged\n", binary: false }]);
    expect(await sh(work, "count-objects")).toBe(objects);
    const commit = (seen: typeof reviewed) =>
      run(changes.prepareCommit({ message: "Review", paths: ["a.txt"], reviewed: seen }, false).pipe((p) => p)).then((ready) =>
        changes.commit(work, ready, false),
      );
    const index = () => sh(work, "diff", "--cached");
    const before = await index();
    for (const side of ["old", "new"] as const) {
      expect((await refused(await commit([{ ...reviewed[0]!, [side]: "stale\n" }]))).code).toBe("conflict");
      expect(await index()).toBe(before);
    }
    write(work, { "a.txt": "changed after review\n" });
    expect((await refused(await commit(reviewed))).code).toBe("conflict");
    expect(await index()).toBe(before);
    write(work, { "a.txt": "base\nstaged\nunstaged\n" });
    await run(await commit(reviewed));
    expect(await sh(work, "show", "HEAD:a.txt")).toBe(read(file));
    expect(await porcelain(work)).toBe("A  other.txt\n");
  });

  it("shows a change of the same size made in the second the index was written", async () => {
    const root = await repo();
    await sh(root, "config", "core.trustctime", "false");
    const second = new Date("2026-01-01T00:00:00Z");
    write(root, { "a.txt": "1\n" });
    utimesSync(join(root, "a.txt"), second, second);
    await commitAll(root, "base");
    utimesSync(join(root, ".git", "index"), second, second);
    write(root, { "a.txt": "2\n" });
    utimesSync(join(root, "a.txt"), second, second);
    expect(await run(reviewDiff(root, null))).toMatchObject([{ path: "a.txt", old: "1\n", new: "2\n" }]);
  });

  it("lists both staged and untracked files of an unborn repository", async () => {
    const work = await repo();
    write(work, { "staged.txt": "staged\n", "untracked.txt": "untracked\n" });
    await sh(work, "add", "staged.txt");
    const files = await run(reviewDiff(work, null));
    expect(files.map((f) => [f.path, f.old, f.new])).toEqual([["staged.txt", null, "staged\n"], ["untracked.txt", null, "untracked\n"]]);
    expect(await porcelain(work)).toBe("A  staged.txt\n?? untracked.txt\n");
    await run(checkReviewPaths(["untracked.txt"], files.slice(1)));
    await run(checkReview(work, files.slice(1)));
    await run(changes.commitChanges(work, "First", false, ["untracked.txt"], true));
    expect(await porcelain(work)).toBe("A  staged.txt\n");
  });

  it("requires both names of a rename and refuses binary changes", async () => {
    const work = await committed({ "old.txt": "text\n" });
    await sh(work, "mv", "old.txt", "new.txt");
    write(work, { "binary.dat": new Uint8Array([0, 1]) as unknown as string });
    const files = await run(reviewDiff(work, null));
    expect(files[0]?.binary).toBe(true);
    expect((await refused(checkReview(work, files.slice(0, 1)))).code).toBe("bad_request");
    const renamed = files.slice(1);
    expect(renamed[0]?.oldPath).toBe("old.txt");
    for (const paths of [null, ["new.txt"], ["new.txt", "old.txt", "binary.dat"], ["new.txt", "old.txt", "old.txt"]]) {
      expect((await refused(checkReviewPaths(paths, renamed))).code, String(paths)).toBe("bad_request");
    }
    await run(checkReviewPaths(["new.txt", "old.txt"], renamed));
    await run(checkReview(work, renamed));
    await run(changes.commitChanges(work, "Rename", false, ["new.txt", "old.txt"], true));
    expect(await sh(work, "show", "--format=", "--name-status", "HEAD")).toBe("R100\told.txt\tnew.txt\n");
    expect(await porcelain(work)).toBe("?? binary.dat\n");
  });

  it("does not let a reviewed file path capture changes inside a folder", async () => {
    const work = await committed({ "name/child": "child\n" });
    rmSync(join(work, "name", "child"));
    rmdirSync(join(work, "name"));
    write(work, { name: "file\n" });
    const files = await run(reviewDiff(work, "name"));
    expect(files.map((f) => f.path)).toEqual(["name", "name/child"]);
    await run(checkReviewPaths(["name"], files.slice(0, 1)));
    expect((await refused(checkReview(work, files.slice(0, 1)))).code).toBe("bad_request");
    expect(await sh(work, "diff", "--cached")).toBe("");
  });
});

describe("git.putFile", () => {
  it("refuses a file that changed since, and puts a removed one back with its folder", async () => {
    const root = await committed({});
    const access = accessTo(root);
    const file = join(root, "src", "a.txt");
    write(root, { "src/a.txt": "after\n" });
    const put = (expected: string | null, text: string | null) => changes.putFile(access, root, "src/a.txt", expected, text);
    expect((await refused(put("other\n", "before\n"))).code).toBe("conflict");
    expect((await refused(put(null, "before\n"))).code).toBe("conflict");
    expect(read(file)).toBe("after\n");
    await run(put("after\n", "before\n"));
    expect(read(file)).toBe("before\n");
    await run(put("before\n", null));
    expect(existsSync(file)).toBe(false);
    rmdirSync(join(root, "src"));
    await run(put(null, "after\n"));
    expect(read(file)).toBe("after\n");
  });

  it("finds a CRLF file a diff showed with LF and keeps its endings", async () => {
    const root = await committed({});
    const access = accessTo(root);
    const path = join(root, "notes.txt");
    const put = (expected: string, text: string) => changes.putFile(access, root, "notes.txt", expected, text);
    write(root, { "notes.txt": "one\r\nTWO\r\n" });
    await run(put("one\nTWO\n", "one\ntwo\n"));
    expect(read(path)).toBe("one\r\ntwo\r\n");
    expect((await refused(put("one\nTWO\n", "x\n"))).code).toBe("conflict");
    // Mixed endings are written as given, and a change of nothing but the endings goes through as asked.
    write(root, { "notes.txt": "a\r\nb\n" });
    await run(put("a\nb\n", "a\nc\n"));
    expect(read(path)).toBe("a\nc\n");
    write(root, { "notes.txt": "a\r\n" });
    await run(put("a\r\n", "a\n"));
    expect(read(path)).toBe("a\n");
  });

  it("writes nowhere the host may not, also through a link", async () => {
    const root = await committed({});
    const outside = tempDir();
    mkdirSync(join(root, "in"));
    symlinkSync(outside, join(root, "out"), "junction");
    const put = changes.putFile(accessTo(root), root, "out/new.txt", null, "x");
    expect((await refused(put)).code).toBe("forbidden");
    expect(existsSync(join(outside, "new.txt"))).toBe(false);
    const link = changes.putFile(accessTo(root), root, "out", null, "x");
    expect((await refused(link)).message).toBe("Symbolic links cannot be reverted from a text diff.");
  });
});
