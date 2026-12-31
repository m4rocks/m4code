import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { capture, forget, MAX_DIGEST_ENTRIES, parseFilePatches, restore, stampPath, take, worktreeDigest } from "./snapshot.ts";
import { commitAll, repo, run, sh, write } from "./test-repo.ts";

describe("snapshots", () => {
  it("keeps carriage returns and reads paths that look like two", () => {
    const patch =
      "diff --git a/foo b/bar.bin b/foo b/bar.bin\nBinary files differ\ndiff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\r\n+two\r\n";
    const parsed = parseFilePatches(patch);
    if ("error" in parsed) throw new Error(parsed.error);
    expect(parsed.files[0]?.new).toBe("foo b/bar.bin");
    expect(parsed.files.map((file) => file.text).join("")).toBe(patch);
  });

  it("reads quoted paths, and says which part it cannot place", () => {
    const quoted = 'diff --git "a/t\\tab\\303\\251" "b/t\\tab\\303\\251"\n';
    const parsed = parseFilePatches(quoted);
    if ("error" in parsed) throw new Error(parsed.error);
    expect(parsed.files[0]?.old).toBe("t\tabé");
    expect(parseFilePatches("diff --git nonsense\n")).toEqual({
      error: "Cannot tell which file this part of the checkpoint changes: diff --git nonsense",
    });
  });

  it("changes the digest when a non-ASCII path's content is edited", async () => {
    const r = await repo();
    write(r, { "café.txt": "one\n" });
    await commitAll(r, "init");
    const before = await run(worktreeDigest(r));
    expect(before).not.toBeNull();
    write(r, { "café.txt": "two and more\n" });
    expect(await run(worktreeDigest(r))).not.toBe(before);
  });

  it.skipIf(process.platform === "win32")("changes the digest when a file's mode changes in place", async () => {
    const r = await repo();
    write(r, { "run.sh": "echo hi\n" });
    await commitAll(r, "init");
    write(r, { "run.sh": "echo hi!\n" });
    const before = await run(worktreeDigest(r));
    expect(before).not.toBeNull();
    chmodSync(join(r, "run.sh"), 0o755);
    expect(await run(worktreeDigest(r))).not.toBe(before);
  });

  it.skipIf(process.platform === "win32")("changes the digest when a dangling symlink is retargeted", async () => {
    const r = await repo();
    const link = join(r, "link");
    symlinkSync("missing-a", link);
    const before = await run(worktreeDigest(r));
    expect(before).not.toBeNull();
    rmSync(link);
    symlinkSync("missing-b", link);
    expect(await run(worktreeDigest(r))).not.toBe(before);
  });

  it("only marks a missing path when the status says it was deleted or renamed away", async () => {
    const r = await repo();
    expect(stampPath(r, " M", "path", "missing.txt")).toBeNull();
    expect(stampPath(r, " D", "path", "missing.txt")).toContain("\tmissing");
    expect(stampPath(r, "R ", "from", "missing.txt")).toContain("\tmissing");
    expect(stampPath(r, "R ", "path", "missing.txt")).toBeNull();
    expect(stampPath(r, " M", "path", "bad\uFFFDname")).toBeNull();
  });

  it("returns no digest for assume-unchanged or skip-worktree files", async () => {
    const r = await repo();
    write(r, { "a.txt": "a\n" });
    await commitAll(r, "init");
    expect(await run(worktreeDigest(r))).not.toBeNull();
    await sh(r, "update-index", "--assume-unchanged", "a.txt");
    expect(await run(worktreeDigest(r))).toBeNull();
    await sh(r, "update-index", "--no-assume-unchanged", "a.txt");
    expect(await run(worktreeDigest(r))).not.toBeNull();
    await sh(r, "update-index", "--skip-worktree", "a.txt");
    expect(await run(worktreeDigest(r))).toBeNull();
  });

  it.skipIf(process.platform !== "linux")("returns no digest for a non-UTF-8 path", async () => {
    const r = await repo();
    writeFileSync(Buffer.concat([Buffer.from(`${r}/`), Buffer.from([0x66, 0x6f, 0x80])]), "x");
    expect(await run(worktreeDigest(r))).toBeNull();
  });

  it("returns no digest when the working tree has more paths than the cap", async () => {
    const r = await repo();
    for (let i = 0; i <= MAX_DIGEST_ENTRIES; i++) writeFileSync(join(r, `f${i}.txt`), "");
    expect(await run(worktreeDigest(r))).toBeNull();
  });

  it("leaves the user's index alone and reverts files", async () => {
    const r = await repo();
    write(r, { "a.txt": "one\n" });
    await commitAll(r, "init");
    write(r, { "staged.txt": "s\n" });
    await sh(r, "add", "staged.txt");
    const index = await sh(r, "diff", "--cached", "--name-status");
    const before = await run(take(r, "s1"));
    write(r, { "a.txt": "two\n", "deep/new.txt": "hi\n" });
    const patch = await run(capture(r, before));
    expect(await run(restore(r, before, patch))).toEqual([]);
    expect(readFileSync(join(r, "a.txt"), "utf8")).toBe("one\n");
    expect(existsSync(join(r, "deep"))).toBe(false);
    expect(await sh(r, "diff", "--cached", "--name-status")).toBe(index);
    expect((await sh(r, "for-each-ref", "--format=%(refname)", "refs/m4code")).trim()).toMatch(/^refs\/m4code\/s1\/\d{13}$/);
    expect(await sh(r, "log", "-1", "--format=%an <%ae>|%cn <%ce>|%s|%P", before)).toBe(
      `m4code <m4code@localhost>|m4code <m4code@localhost>|m4code snapshot|${(await sh(r, "rev-parse", "HEAD")).trim()}\n`,
    );
  });

  it("falls back to the snapshot for a file edited since the turn", async () => {
    const r = await repo();
    write(r, { "a.txt": "one\n", "b.txt": "b\n" });
    await commitAll(r, "init");
    const before = await run(take(r, "s1"));
    write(r, { "a.txt": "two\n", "b.txt": "B\n", "new.txt": "n\n" });
    const patch = await run(capture(r, before));
    write(r, { "a.txt": "three\n", "new.txt": "edited\n" });
    expect(await run(restore(r, before, patch))).toEqual(["a.txt", "new.txt"]);
    expect([readFileSync(join(r, "a.txt"), "utf8"), readFileSync(join(r, "b.txt"), "utf8")]).toEqual(["one\n", "b\n"]);
    expect(existsSync(join(r, "new.txt"))).toBe(false);
  });

  it("forgets one session's snapshots, older names too, and keeps the newest hundred", async () => {
    const r = await repo();
    await commitAll(r, "init");
    const head = (await sh(r, "rev-parse", "HEAD")).trim();
    const names = ["s1-3/1", "s2/1", ...Array.from({ length: 101 }, (_, i) => `s1/${100 + i}`)];
    // One git call for all of them: a process per ref takes many seconds on Windows.
    execFileSync("git", ["update-ref", "--stdin"], { cwd: r, input: names.map((name) => `create refs/m4code/${name} ${head}\n`).join("") });
    await run(take(r, "s1"));
    const left = async () => (await sh(r, "for-each-ref", "--format=%(refname)", "refs/m4code")).split("\n").filter(Boolean);
    const own = (await left()).filter((name) => name.startsWith("refs/m4code/s1/"));
    expect(own).toHaveLength(100);
    expect(own).not.toContain("refs/m4code/s1/101");
    expect(own).toContain("refs/m4code/s1/102");
    await run(forget(r, "s1"));
    expect(await left()).toEqual(["refs/m4code/s2/1"]);
  });
});
