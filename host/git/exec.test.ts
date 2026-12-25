import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { git, gitSucceeds, readBlobs, retryStartup } from "./exec.ts";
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

  it("tries again only when Windows could not load git before it ran", async () => {
    const out = (code: number, text = "") => ({ code, stdout: Buffer.from(text), stderr: "" });
    const unloaded = out(0xc0000142);

    let attempts = 0;
    const flaky = Effect.suspend(() => Effect.succeed(attempts++ === 0 ? unloaded : out(0, "ok")));
    expect(await Effect.runPromise(retryStartup(flaky, true))).toEqual(out(0, "ok"));
    expect(attempts).toBe(2);

    for (const [windows, code, tries] of [
      [true, 0xc0000142, 3],
      [false, 0xc0000142, 1],
      [true, 1, 1],
    ] as const) {
      let count = 0;
      const effect = Effect.suspend(() => {
        count++;
        return Effect.succeed(out(code));
      });
      expect(await Effect.runPromise(retryStartup(effect, windows))).toEqual(out(code));
      expect(count, `${windows} ${code}`).toBe(tries);
    }

    let spoke = 0;
    const saidSomething = Effect.suspend(() => {
      spoke++;
      return Effect.succeed({ ...unloaded, stderr: "fatal" });
    });
    expect(await Effect.runPromise(retryStartup(saidSomething, true))).toEqual({ ...unloaded, stderr: "fatal" });
    expect(spoke).toBe(1);
  });
});
