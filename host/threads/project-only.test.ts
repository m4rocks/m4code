import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, expect, test } from "vite-plus/test";

import { tempDir } from "../git/test-repo.ts";
import { canBlockWrites, NO_FILES } from "../platform/write-block.ts";
import { closeTestHosts, type TestHost, testHost } from "../test-host.ts";
import { storeThread } from "./create.ts";
import { projectBlock, setProjectOnly } from "./project-only.ts";

afterEach(closeTestHosts);

test("a child whose worktree was being made when its parent was held is held too", async () => {
  let h: TestHost | null = null;
  let parent = "";
  h = await testHost({
    extensions: {
      worktrees: {
        startIn: (at) => Effect.succeed(at),
        // Switched on while git works.
        create: (at) => Effect.sync(() => (setProjectOnly(h!.host, parent, true), join(at, "new"))),
        removeIfMerged: () => Effect.void,
      },
    },
  });
  h.host.db.addProject(h.folder, "Demo", true);
  parent = h.add().id;
  const child = await Effect.runPromise(storeThread(h.host, { cwd: h.folder, parentId: parent, worktree: true, anywhere: true }));
  expect([child.projectOnly, h.host.db.thread(child.id)?.projectOnly]).toEqual([true, true]);
});

test("a data folder it can't ready is a failure in words, not a crash", async () => {
  const data = tempDir();
  writeFileSync(join(data, "bridge"), "a file");
  const error = await Effect.runPromise(Effect.flip(Effect.scoped(projectBlock({ data }, tempDir(), NO_FILES))));
  expect(error.message).toContain("couldn't keep this session's writes in its project");
  rmSync(data, { recursive: true });
});

test.skipIf(!canBlockWrites())("a forged .git commondir does not open an unrelated external repository", async () => {
  const root = tempDir();
  const other = join(root, "other");
  const project = join(root, "project");
  const data = join(root, "data");
  mkdirSync(other);
  execFileSync("git", ["init", "-q"], { cwd: other });
  mkdirSync(join(project, ".git"), { recursive: true });
  writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(project, ".git", "commondir"), `${join(other, ".git")}\n`);
  const probe = join(other, ".git", "pwned");
  const status = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const block = yield* projectBlock({ data }, project, NO_FILES);
        const how = yield* block.wrap({
          program: process.execPath,
          args: ["-e", 'require("node:fs").writeFileSync(process.argv[1], "x")', probe],
          env: { ...process.env, ...block.env },
          cwd: project,
        });
        try {
          execFileSync(how.program, [...how.args], { cwd: how.cwd, env: how.env, stdio: "ignore" });
          return 0;
        } catch {
          return 1;
        }
      }),
    ),
  );
  expect(status).not.toBe(0);
  rmSync(root, { recursive: true, force: true });
});

test.skipIf(!canBlockWrites())("a git submodule can still commit inside its module gitdir when held", async () => {
  const root = tempDir();
  const up = join(root, "up");
  const main = join(root, "main");
  const data = join(root, "data");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "ignore" });
  mkdirSync(up);
  git(up, "init", "-q");
  git(up, "commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(main);
  git(main, "init", "-q");
  git(main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", up, "sub");
  const sub = join(main, "sub");
  const status = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const block = yield* projectBlock({ data }, sub, NO_FILES);
        const how = yield* block.wrap({
          program: "git",
          args: ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "sub-commit"],
          env: { ...process.env, ...block.env },
          cwd: sub,
        });
        execFileSync(how.program, [...how.args], { cwd: how.cwd, env: how.env, stdio: "ignore" });
        return 0;
      }),
    ),
  );
  expect(status).toBe(0);
  rmSync(root, { recursive: true, force: true });
});
