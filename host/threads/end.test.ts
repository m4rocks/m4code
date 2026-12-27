import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";

import { git } from "../git/exec.ts";
import { take } from "../git/snapshot.ts";
import { commitAll, repo, write } from "../git/test-repo.ts";
import { configPath, writeConfig } from "../mcp/config.ts";
import { closeTestHosts, type TestHost, testHost } from "../test-host.ts";
import { deleteThread, publishClose, setClosed } from "./end.ts";

afterEach(closeTestHosts);

const WAIT = { timeout: 20_000, interval: 20 };
const wrote = (data: string, ids: readonly string[]) => {
  for (const id of ids) writeConfig(data, id, { targets: ["codex"], off: [] });
};
const exists = (data: string, id: string) => existsSync(configPath(data, id));

/** Keeps a running session's stop pending until the test lets it go. */
function holdStop(h: TestHost) {
  let release: (() => void) | null = null;
  const running = vi.spyOn(h.host.sessions, "running").mockReturnValueOnce({} as never).mockReturnValue(null);
  const stop = vi.spyOn(h.host.sessions, "stop").mockImplementationOnce(() =>
    Effect.promise(() => new Promise<boolean>((done) => void (release = () => done(true)))),
  );
  return {
    wait: () => vi.waitFor(() => expect(release).not.toBeNull(), WAIT),
    release: () => release!(),
    restore: () => {
      running.mockRestore();
      stop.mockRestore();
    },
  };
}

test("deleting a session removes the MCP config of every session under it", async () => {
  const h = await testHost();
  const root = h.add();
  const child = h.add({ parentId: root.id });
  const grandchild = h.add({ parentId: child.id });
  const other = h.add();
  wrote(h.host.data, [root.id, child.id, grandchild.id, other.id]);

  await Effect.runPromise(deleteThread(h.host, root.id));

  expect([exists(h.host.data, root.id), exists(h.host.data, child.id), exists(h.host.data, grandchild.id)]).toEqual([
    false,
    false,
    false,
  ]);
  expect(exists(h.host.data, other.id)).toBe(true);
});

test("a config that cannot be removed does not stop a session from being deleted", async () => {
  const h = await testHost();
  const root = h.add();
  const child = h.add({ parentId: root.id });
  const other = h.add();
  wrote(h.host.data, [child.id, other.id]);
  // A directory where the file should be makes rmSync throw.
  mkdirSync(configPath(h.host.data, root.id), { recursive: true });

  await Effect.runPromise(deleteThread(h.host, root.id));

  expect(h.host.db.thread(root.id)).toBe(null);
  expect(h.host.db.thread(child.id)).toBe(null);
  expect([exists(h.host.data, child.id), exists(h.host.data, other.id)]).toEqual([false, true]);
});

test("closing a session removes the MCP config of it and its children, even one written while stopping", async () => {
  const h = await testHost();
  const root = h.add();
  const child = h.add({ parentId: root.id });
  const other = h.add();
  wrote(h.host.data, [root.id, child.id, other.id]);
  // A running session keeps shutdown open long enough for a settings push to rewrite the file.
  const stopping = holdStop(h);

  try {
    expect(setClosed(h.host, root.id, true)).toBe(null);
    await stopping.wait();
    wrote(h.host.data, [root.id]);
    stopping.release();
    await vi.waitFor(() => expect([exists(h.host.data, root.id), exists(h.host.data, child.id)]).toEqual([false, false]), WAIT);
    expect(exists(h.host.data, other.id)).toBe(true);

    // Reopening does not bring back a stale config.
    expect(setClosed(h.host, root.id, false)).toBe(null);
    expect(exists(h.host.data, root.id)).toBe(false);
  } finally {
    stopping.restore();
  }
});

test("reopening while the session is stopping keeps its MCP config", async () => {
  const h = await testHost();
  const root = h.add();
  wrote(h.host.data, [root.id]);
  const stopping = holdStop(h);

  try {
    expect(setClosed(h.host, root.id, true)).toBe(null);
    await stopping.wait();
    wrote(h.host.data, [root.id]);
    expect(setClosed(h.host, root.id, false)).toBe(null);
    stopping.release();
    await vi.waitFor(() => expect(h.asked).toContain(`remove if merged ${root.id}`), WAIT);
    expect(exists(h.host.data, root.id)).toBe(true);
  } finally {
    stopping.restore();
  }
});

test("a config that cannot be removed does not stop closing or its other cleanup", async () => {
  const h = await testHost();
  const root = h.add();
  const child = h.add({ parentId: root.id });
  wrote(h.host.data, [child.id]);
  mkdirSync(configPath(h.host.data, root.id), { recursive: true });

  expect(setClosed(h.host, root.id, true)).toBe(null);

  await vi.waitFor(() => {
    expect(exists(h.host.data, child.id)).toBe(false);
    expect(h.asked).toContain(`remove if merged ${root.id}`);
  }, WAIT);
});

test("a close published from outside setClosed also cleans up its config", async () => {
  const h = await testHost();
  const thread = h.add();
  wrote(h.host.data, [thread.id]);
  h.host.db.setStamp(thread.id, "closed", Date.now());

  publishClose(h.host, thread.id, true);

  await vi.waitFor(() => expect(exists(h.host.data, thread.id)).toBe(false), WAIT);
});

test("deleting a session that moved removes its checkpoints' refs from the repository it left too", async () => {
  const h = await testHost();
  const [from, to] = [await repo(join(h.folder, "from")), await repo(join(h.folder, "to"))];
  write(from, { "a.txt": "a" });
  await commitAll(from, "first");
  const thread = h.add({ cwd: to });
  const ref = await Effect.runPromise(take(from, thread.id));
  h.host.db.addCheckpoint(thread.id, from, { ordinal: 1, gitRef: ref, entryIndex: 0, createdAt: 0, prompt: "" });
  const refs = () => Effect.runPromise(git(from, ["for-each-ref", "--format=%(refname)", "refs/m4code"]));
  expect((await refs()).trim()).not.toBe("");
  await Effect.runPromise(deleteThread(h.host, thread.id));
  expect((await refs()).trim()).toBe("");
});
