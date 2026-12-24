import { afterEach, describe, expect, it } from "vite-plus/test";

import { git, gitSucceeds, readBlobs } from "./exec.ts";
import { commitAll, refused, repo, run, tempDir, write } from "./test-repo.ts";
import { withoutLoginShell } from "../platform/test-program.ts";

const path = process.env["PATH"];
afterEach(() => {
  process.env["PATH"] = path;
});

describe("exec", () => {
  it("says so when git is missing", async () => {
    withoutLoginShell();
    process.env["PATH"] = tempDir();
    expect((await refused(git(".", ["status"]))).message).toBe("could not run git: program not found");
    expect(await run(gitSucceeds(".", ["status"]))).toBe(false);
  });

  it("reads many objects at once, and what is not a blob as not there", async () => {
    const root = await repo();
    write(root, { "a b": "one\n", "dir/c": "two", "empty": "" });
    await commitAll(root, "one");
    const found = await run(readBlobs(root, ["HEAD:a b", "HEAD:none", "HEAD:dir", "HEAD:empty", "HEAD:dir/c", "HEAD:x\ny"]));
    expect(found.map((bytes) => bytes?.toString() ?? null)).toEqual(["one\n", null, null, "", "two", null]);
  });
});
