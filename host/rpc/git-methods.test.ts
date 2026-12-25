import { join } from "node:path";

import { Effect } from "effect";
import { expect, test } from "vite-plus/test";

import { git } from "../git/exec.ts";
import { commitAll, repo, tempDir, write } from "../git/test-repo.ts";
import { closeTestHosts, testHost } from "../test-host.ts";
import { gitMethods } from "./git-methods.ts";

test("status diff commit branches switch and checkpoint refusals reach the real repository", async () => {
  const h = await testHost();
  try {
    // The temp folder is inside home on Windows only; a project is allowed anywhere.
    h.host.db.addProject(h.folder, "test", true);
    const cwd = await repo(join(h.folder, "repo"));
    write(cwd, { "a.txt": "a\n" });
    await commitAll(cwd, "first");
    const area = gitMethods(h.host);
    const call = (method: string, params: unknown) => Effect.runPromise(area(h.client(), method, params));
    write(cwd, { "a.txt": "b\n" });
    expect(await call("git.diff", { cwd })).toMatchObject([{ path: "a.txt", old: "a\n", new: "b\n" }]);
    await call("git.commit", { cwd, message: "Change a", push: false });
    expect((await Effect.runPromise(git(cwd, ["log", "-1", "--format=%s"]))).trim()).toBe("Change a");
    expect(await call("git.branches", { cwd })).toMatchObject({ current: "main", local: ["main"] });
    await call("git.switch", { cwd, branch: "next", create: true });
    expect(await call("git.branches", { cwd })).toMatchObject({ current: "next" });
    const thread = h.add({ cwd });
    expect(
      await Effect.runPromise(area(h.client(), "git.checkpointFiles", { threadId: thread.id, ordinal: 1 }).pipe(Effect.result)),
    ).toMatchObject({ _tag: "Failure", failure: { code: "not_found", message: "No such checkpoint." } });
  } finally {
    await closeTestHosts();
  }
});

test("all cwd calls refuse before running git, with validation in Rust order", async () => {
  const h = await testHost();
  try {
    const outside = tempDir();
    const area = gitMethods({ ...h.host, folders: { roots: () => [], allows: () => false } });
    for (const method of ["git.status", "git.push", "git.pull", "git.branches"])
      expect(await Effect.runPromise(area(h.client(), method, { cwd: outside }).pipe(Effect.result))).toMatchObject({
        _tag: "Failure",
        failure: { code: "forbidden", message: `${outside} is outside the folders this host may work in.` },
      });
    expect(
      await Effect.runPromise(area(h.client(), "git.diff", { cwd: outside, path: "../escape" }).pipe(Effect.result)),
    ).toMatchObject({ _tag: "Failure", failure: { code: "bad_request" } });
    expect(
      await Effect.runPromise(area(h.client(), "git.commit", { cwd: outside, message: "", push: false }).pipe(Effect.result)),
    ).toMatchObject({ _tag: "Failure", failure: { message: "Write a commit message first." } });
  } finally {
    await closeTestHosts();
  }
});
