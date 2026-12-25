import { Effect } from "effect";
import { expect, test } from "vite-plus/test";

import { git, gitBytes } from "./exec.ts";
import { repo } from "./test-repo.ts";

test("git failures name the subcommand after configuration options", async () => {
  const cwd = await repo();
  const calls = [git, (at: string, args: readonly string[]) => Effect.map(gitBytes(at, args), (bytes) => bytes.toString())];
  for (const call of calls) {
    const result = await Effect.runPromise(
      call(cwd, ["-c", "color.ui=false", "rev-parse", "--verify", "no-such-ref"]).pipe(Effect.result),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { message: expect.stringMatching(/^git rev-parse failed:/) } });
  }
});

test("a git that fails without a word says how it ended", async () => {
  const result = await Effect.runPromise(git(await repo(), ["config", "--get", "no.such"]).pipe(Effect.result));
  expect(result).toMatchObject({ _tag: "Failure", failure: { message: "git config failed: it said nothing and ended with 1" } });
});
