import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { expect, test } from "vite-plus/test";

import { repo, tempDir } from "../git/test-repo.ts";
import { collectPaths, eventPaths } from "./watch.ts";

test("a burst too wide to list reports the whole root", () => {
  expect(eventPaths(new Set(Array.from({ length: 201 }, (_, n) => `${n}.txt`)))).toEqual([]);
  expect(eventPaths(new Set(Array.from({ length: 200 }, (_, n) => `${n}.txt`)))).toHaveLength(200);
});

test("a changed file is relative to its root and git is not reported", async () => {
  const root = tempDir();
  expect(
    await Effect.runPromise(collectPaths(root, [join(root, "src/main.rs"), join(root, ".git/HEAD"), join(root, "hello.txt")])),
  ).toEqual(["hello.txt", "src/main.rs"]);
});

test("a gitignored file is not reported", async () => {
  const root = await repo();
  writeFileSync(join(root, ".gitignore"), "target/\n");
  mkdirSync(join(root, "target"));
  expect(await Effect.runPromise(collectPaths(root, [join(root, "target/build.o"), join(root, "kept.txt")]))).toEqual([
    "kept.txt",
  ]);
});
