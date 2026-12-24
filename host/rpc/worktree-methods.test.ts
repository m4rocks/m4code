import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, expect, test } from "vite-plus/test";

import { commitAll, repo, write } from "../git/test-repo.ts";
import { closeTestHosts, testHost } from "../test-host.ts";
import { createWorktrees } from "../threads/worktrees.ts";
import { worktreeMethods } from "./worktree-methods.ts";

afterEach(closeTestHosts);
test("worktree calls list and inspect and refuse untrusted folders and parameters", async () => {
  const h = await testHost();
  h.host.db.addProject(h.folder, "test", true);
  const cwd = await repo(join(h.folder, "repo"));
  write(cwd, { a: "a" });
  await commitAll(cwd, "first");
  const trees = createWorktrees(h.host, { store: join(h.folder, "store") });
  const area = worktreeMethods(h.host, trees);
  expect(await Effect.runPromise(area(h.client(), "worktrees.list", { cwd }))).toMatchObject({
    mainCheckout: cwd,
    worktrees: [{ main: true, current: true }],
  });
  expect(await Effect.runPromise(area(h.client(), "worktrees.inspect", { folder: cwd }))).toMatchObject({
    folder: cwd,
    files: 0,
    createdByM4code: false,
  });
  expect(
    await Effect.runPromise(area(h.client(), "worktrees.switch", { threadId: "missing" }).pipe(Effect.result)),
  ).toMatchObject({ _tag: "Failure", failure: { message: "No such thread." } });
  const denied = worktreeMethods({ folders: { allows: () => false } }, trees);
  expect(await Effect.runPromise(denied(h.client(), "worktrees.list", { cwd }).pipe(Effect.result))).toMatchObject({
    _tag: "Failure",
    failure: { code: "forbidden" },
  });
});
