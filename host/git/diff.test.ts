import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { checkpointDiff, checkpointFiles, checkpointSpan, diffFiles, diffs } from "./diff.ts";
import { take } from "./snapshot.ts";
import { commitAll, refused, repo, run, sh, tempDir, write } from "./test-repo.ts";

const committed = async () => {
  const root = await repo();
  await commitAll(root, "one");
  return root;
};
const paths = (files: readonly { path: string }[]) => files.map((file) => file.path);

describe("diffs", () => {
  it.skipIf(process.platform === "win32")("shows where a link points and never reads through it", async () => {
    const root = await committed();
    const secret = join(tempDir(), "secret.txt");
    write(tempDir(), {});
    symlinkSync(secret, join(root, "leak"));
    const found = await run(diffs(root, { kind: "unstaged" }, null));
    expect(found[0]?.new).toBe(secret);
  });

  it("lists each changed untracked file of a checkpoint once and untouched ones never", async () => {
    const root = await committed();
    write(root, { "untouched.txt": "one", "edited.txt": "one", "untouched.bin": new Uint8Array([0, 1]), "edited.bin": new Uint8Array([0, 1]) });
    const before = await run(take(root, "s1"));
    write(root, { "edited.txt": "two", "made.txt": "new", "edited.bin": new Uint8Array([0, 2]) });
    const found = await run(diffs(root, { kind: "since", rev: before }, null));
    expect(found.map((f) => [f.path, f.old, f.new])).toEqual([
      ["edited.bin", null, null],
      ["edited.txt", "one", "two"],
      ["made.txt", null, "new"],
    ]);
  });

  it("does not count CRLF endings alone as a change to a checkpoint", async () => {
    const root = await committed();
    await sh(root, "config", "core.autocrlf", "true");
    write(root, { "notes.txt": "one\r\ntwo\r\n" });
    const before = await run(take(root, "s1"));
    expect(await run(diffs(root, { kind: "since", rev: before }, null))).toEqual([]);
    write(root, { "notes.txt": "one\r\nTWO\r\n" });
    const found = await run(diffs(root, { kind: "since", rev: before }, null));
    expect(found.map((f) => [f.old, f.new])).toEqual([["one\ntwo\n", "one\r\nTWO\r\n"]]);
  });

  it("does not read a file's name as a pattern", async () => {
    const root = await repo();
    write(root, { "[id]/tracked.txt": "one\n", "i/tracked.txt": "one\n" });
    await commitAll(root, "one");
    write(root, { "[id]/tracked.txt": "two\n", "i/tracked.txt": "two\n", "[id]/new.txt": "new\n", "i/new.txt": "new\n" });
    for (const name of ["[id]/tracked.txt", "[id]/new.txt"]) {
      expect(paths(await run(diffs(root, { kind: "unstaged" }, name)))).toEqual([name]);
    }
  });

  it("carries what each side of a file holds", async () => {
    const root = await repo();
    write(root, { "a.txt": "one\n", "gone.txt": "g\n" });
    await commitAll(root, "one");
    write(root, { "a.txt": "one\ntwo\n", "new.txt": "hello\n", "bin.dat": new Uint8Array([0, 1, 2]), "latin.txt": new Uint8Array([233]), "big.txt": "x".repeat((1 << 21) + 1) });
    await sh(root, "rm", "-q", "gone.txt");
    const files = await run(diffs(root, { kind: "unstaged" }, null));
    expect(paths(files)).toEqual(["a.txt", "big.txt", "bin.dat", "latin.txt", "new.txt"]);
    expect([files[0]?.old, files[0]?.new]).toEqual(["one\n", "one\ntwo\n"]);
    for (const at of [1, 2, 3]) expect(files[at]).toMatchObject({ binary: true, old: null, new: null });
    expect([files[4]?.old, files[4]?.new]).toEqual([null, "hello\n"]);
    await sh(root, "add", "-A");
    const staged = await run(diffs(root, { kind: "staged" }, null));
    expect([staged[0]?.old, staged[0]?.new]).toEqual(["one\n", "one\ntwo\n"]);
    expect(staged.find((f) => f.path === "gone.txt")).toMatchObject({ old: "g\n", new: null });
    expect(await run(diffs(root, { kind: "unstaged" }, null))).toEqual([]);
  });

  it("names a rename by both paths and compares two commits", async () => {
    const root = await repo();
    write(root, { "old name.txt": "a\nb\nc\n" });
    await commitAll(root, "one");
    await sh(root, "mv", "old name.txt", "néw name.txt");
    const [staged] = await run(diffs(root, { kind: "staged" }, null));
    expect(staged).toMatchObject({ path: "néw name.txt", oldPath: "old name.txt", old: "a\nb\nc\n", new: "a\nb\nc\n" });
    await commitAll(root, "two");
    const between = await run(diffs(root, { kind: "between", before: "HEAD~1", after: "HEAD" }, null));
    expect(between).toEqual([staged]);
  });

  it("spans a checkpoint to the next one, or to the working tree", async () => {
    const root = await committed();
    const at = async (ordinal: number) => ({ ordinal, gitRef: await run(take(root, "s")), entryIndex: 0, createdAt: 0, prompt: "" });
    write(root, { "a.txt": "1" });
    const first = await at(1);
    write(root, { "a.txt": "2" });
    const second = await at(2);
    write(root, { "a.txt": "3", "b.txt": "b" });
    const all = [first, second];
    expect(checkpointSpan(all, 1)).toEqual([first.gitRef, second.gitRef]);
    expect(checkpointSpan(all, 2)).toEqual([second.gitRef, null]);
    expect((await run(checkpointDiff(root, all, 1))).map((f) => [f.old, f.new])).toEqual([["1", "2"]]);
    expect(paths(await run(checkpointDiff(root, all, 2)))).toEqual(["a.txt", "b.txt"]);
    expect(await run(checkpointFiles(root, all, 1))).toEqual(["a.txt", "b.txt"]);
    expect((await refused(checkpointFiles(root, all, 3))).message).toBe("No such checkpoint.");
  });

  it("works from a subfolder, and says why a folder has no repository", async () => {
    const root = await committed();
    mkdirSync(join(root, "sub"));
    write(root, { "a.txt": "a" });
    expect(paths(await run(diffFiles({ cwd: join(root, "sub"), only: null, staged: false, review: false })))).toEqual(["a.txt"]);
    const why = await refused(diffFiles({ cwd: tempDir(), only: null, staged: false, review: false }));
    expect(why.message).toMatch(/^git rev-parse failed: fatal: not a git repository/);
  });
});
