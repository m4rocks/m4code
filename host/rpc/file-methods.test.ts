import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { expect, test } from "vite-plus/test";

import { isSameOrUnder } from "../platform/paths.ts";
import { repo, tempDir } from "../git/test-repo.ts";
import type { Client } from "../server/client.ts";
import { fileMethods } from "./file-methods.ts";

const client: Client = {
  connection: "a",
  identity: { device: null, scopes: ["read", "write"] },
  subscriptions: new Set(),
  appends: false,
  lazyImages: false,
  isGone: () => false,
};

test("the tree creates moves copies and deletes without overwriting; saves refuse newer text", async () => {
  const dir = await repo();
  const call = (method: string, params: unknown) =>
    Effect.runPromise(
      fileMethods({ allows: (path) => isSameOrUnder(path, dir), roots: () => [dir] }, { home: () => dir })(
        client,
        method,
        params,
      ),
    );
  await call("files.create", { path: join(dir, "a.txt") });
  await call("files.create", { path: join(dir, "dir"), dir: true });
  writeFileSync(join(dir, "a.txt"), "kept");
  expect(await call("files.copy", { from: join(dir, "a.txt"), into: dir })).toBe(join(dir, "a copy.txt"));
  await call("files.rename", { from: join(dir, "a copy.txt"), to: join(dir, "dir/b.txt") });
  await call("files.delete", { path: join(dir, "dir") });
  await call("files.write", { path: join(dir, "a.txt"), expected: "kept", text: "mine" });
  const refused = await Effect.runPromise(
    fileMethods({ allows: () => true, roots: () => [dir] }, { home: () => dir })(client, "files.write", {
      path: join(dir, "a.txt"),
      expected: "kept",
      text: "lost",
    }).pipe(Effect.result),
  );
  expect(refused).toMatchObject({ _tag: "Failure", failure: { code: "conflict" } });
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("mine");
});

test("listing stays inside its project, and scanning is guarded", async () => {
  const dir = tempDir();
  const outside = tempDir();
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "a.ts"), "export function hello() {}\n");
  const area = fileMethods({ allows: (path) => isSameOrUnder(path, dir), roots: () => [dir] }, { home: () => dir });
  expect(await Effect.runPromise(area(client, "files.symbols", { root: dir, query: "hello" }))).toMatchObject([
    { name: "hello", line: 1 },
  ]);
  for (const method of ["files.search", "files.symbols", "files.architecture"])
    expect(await Effect.runPromise(area(client, method, { root: outside, query: "hello" }).pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { code: "forbidden" },
    });
  expect(
    await Effect.runPromise(area(client, "files.list", { root: join(dir, "sub"), path: dir }).pipe(Effect.result)),
  ).toMatchObject({ _tag: "Failure", failure: { code: "forbidden", message: "That folder is not in this project." } });
});
