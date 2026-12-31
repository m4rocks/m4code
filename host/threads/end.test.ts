import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { git } from "../git/exec.ts";
import { take } from "../git/snapshot.ts";
import { commitAll, repo, write } from "../git/test-repo.ts";
import { configPath, writeConfig } from "../mcp/config.ts";
import { closeTestHosts, type TestHost, testHost } from "../test-host.ts";
import { deleteOldThreads, deleteThread, publishClose, setClosed } from "./end.ts";

afterEach(closeTestHosts);

const WAIT = { timeout: 20_000, interval: 20 };
const wrote = (data: string, ids: readonly string[]) => {
  for (const id of ids) writeConfig(data, id, { targets: ["codex"], off: [] });
};
const exists = (data: string, id: string) => existsSync(configPath(data, id));

const DAY = 86_400_000;

/** Adds a session closed `daysAgo` days ago, pinned, snoozed or working when asked. */
function addClosed(
  h: TestHost,
  daysAgo: number,
  options: { pinned?: boolean; snoozed?: boolean; status?: ThreadSummary["status"]; parentId?: string | null; cwd?: string } = {},
): ThreadSummary {
  const thread = h.add({
    status: options.status ?? "stopped",
    ...(options.parentId !== undefined ? { parentId: options.parentId } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
  });
  const now = Date.now();
  const at = now - daysAgo * DAY;
  h.host.db.setStamp(thread.id, "closed", at);
  h.host.db.touchActivity(thread.id, at);
  if (options.pinned) h.host.db.setStamp(thread.id, "pinned", now - daysAgo * DAY);
  if (options.snoozed) h.host.db.setStamp(thread.id, "snoozed", now + DAY);
  return thread;
}

/** The sessions an old-closed sweep may take, and the neighbours it must leave alone. */
function oldAndKept(h: TestHost) {
  const oldRoot = addClosed(h, 31);
  const oldChild = addClosed(h, 31, { parentId: oldRoot.id });
  const olderRoot = addClosed(h, 45);
  const recent = addClosed(h, 10);
  const open = h.add();
  const snoozed = addClosed(h, 31, { snoozed: true });
  const pinned = addClosed(h, 31, { pinned: true });
  const busy = addClosed(h, 31, { status: "working" });
  return { oldRoot, oldChild, olderRoot, recent, open, snoozed, pinned, busy };
}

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

test("deleteOldThreads with dryRun counts only old closed roots and deletes nothing", async () => {
  const h = await testHost();
  const kept = oldAndKept(h);

  expect(await Effect.runPromise(deleteOldThreads(h.host, 30, true))).toEqual({ count: 2, deleted: [] });

  for (const thread of Object.values(kept)) expect(h.host.db.thread(thread.id)).not.toBe(null);
});

test("deleteOldThreads deletes old closed roots and their children, leaving the rest", async () => {
  const h = await testHost();
  const { oldRoot, oldChild, olderRoot, recent, open, snoozed, pinned, busy } = oldAndKept(h);

  const result = await Effect.runPromise(deleteOldThreads(h.host, 30));

  expect(result.count).toBe(2);
  expect([...result.deleted].sort()).toEqual([oldRoot.id, olderRoot.id].sort());
  expect(h.host.db.thread(oldRoot.id)).toBe(null);
  expect(h.host.db.thread(oldChild.id)).toBe(null);
  expect(h.host.db.thread(olderRoot.id)).toBe(null);
  for (const thread of [recent, open, snoozed, pinned, busy]) expect(h.host.db.thread(thread.id)).not.toBe(null);
});

test("deleteOldThreads skips a tree that will not stop instead of aborting the rest", async () => {
  const h = await testHost();
  const first = addClosed(h, 31);
  const second = addClosed(h, 31);
  const stop = vi.spyOn(h.host.sessions, "stop").mockImplementationOnce(() => Effect.succeed(false));

  let result: { count: number; deleted: string[] };
  try {
    result = await Effect.runPromise(deleteOldThreads(h.host, 30));
  } finally {
    stop.mockRestore();
  }

  expect(result.count).toBe(1);
  expect(result.deleted).toHaveLength(1);
  const remaining = [first, second].filter((thread) => h.host.db.thread(thread.id) !== null);
  expect(remaining).toHaveLength(1);
  expect(remaining[0]?.id).not.toBe(result.deleted[0]);
});

test("deleteOldThreads skips a tree whose child is pinned, snoozed or busy", async () => {
  const h = await testHost();
  const pinnedRoot = addClosed(h, 31);
  const pinnedChild = addClosed(h, 31, { parentId: pinnedRoot.id, pinned: true });
  const workingRoot = addClosed(h, 31);
  const workingChild = addClosed(h, 31, { parentId: workingRoot.id, status: "working" });
  const old = addClosed(h, 31);

  expect(await Effect.runPromise(deleteOldThreads(h.host, 30, true))).toEqual({ count: 1, deleted: [] });
  const result = await Effect.runPromise(deleteOldThreads(h.host, 30));

  expect(result).toEqual({ count: 1, deleted: [old.id] });
  for (const kept of [pinnedRoot, pinnedChild, workingRoot, workingChild]) expect(h.host.db.thread(kept.id)).not.toBe(null);
  expect(h.host.db.thread(old.id)).toBe(null);
});

test("deleteOldThreads leaves snapshot refs and rows when a session is reopened while collecting what to delete", async () => {
  const h = await testHost();
  const r = await repo(join(h.folder, "repo"));
  write(r, { "a.txt": "a" });
  await commitAll(r, "first");
  const root = addClosed(h, 31, { cwd: r });
  const child = addClosed(h, 31, { parentId: root.id, cwd: r });
  const ref = await Effect.runPromise(take(r, child.id));
  h.host.db.addCheckpoint(child.id, r, { ordinal: 1, gitRef: ref, entryIndex: 0, createdAt: 0, prompt: "" });
  const refs = () => Effect.runPromise(git(r, ["for-each-ref", "--format=%(refname)", "refs/m4code"]));
  expect((await refs()).trim()).not.toBe("");
  let changed = false;
  const original = h.host.db.checkpointRepo.bind(h.host.db);
  const spy = vi.spyOn(h.host.db, "checkpointRepo").mockImplementation((threadId, ordinal) => {
    if (!changed) {
      changed = true;
      setClosed(h.host, root.id, false);
    }
    return original(threadId, ordinal);
  });
  let result: { count: number; deleted: string[] };
  try {
    result = await Effect.runPromise(deleteOldThreads(h.host, 30));
  } finally {
    spy.mockRestore();
  }

  expect(result!).toEqual({ count: 0, deleted: [] });
  expect(h.host.db.thread(root.id)).not.toBe(null);
  expect(h.host.db.thread(child.id)).not.toBe(null);
  expect((await refs()).trim()).not.toBe("");
});

test("deleteOldThreads skips a tree with a recently active side chat under an old closed root", async () => {
  const h = await testHost();
  const root = addClosed(h, 31);
  const side = h.add({ parentId: root.id, side: true });

  expect(await Effect.runPromise(deleteOldThreads(h.host, 30, true))).toEqual({ count: 0, deleted: [] });
  expect(await Effect.runPromise(deleteOldThreads(h.host, 30))).toEqual({ count: 0, deleted: [] });
  expect(h.host.db.thread(root.id)).not.toBe(null);
  expect(h.host.db.thread(side.id)).not.toBe(null);
});

test("deleteOldThreads skips a tree with a queued message under it", async () => {
  const h = await testHost();
  const root = addClosed(h, 31);
  const child = addClosed(h, 31, { parentId: root.id });
  h.host.db.enqueue(child.id, { id: "q", text: "later", attachments: [], createdAt: Date.now() });

  expect(await Effect.runPromise(deleteOldThreads(h.host, 30, true))).toEqual({ count: 0, deleted: [] });
  expect(await Effect.runPromise(deleteOldThreads(h.host, 30))).toEqual({ count: 0, deleted: [] });
  expect(h.host.db.thread(root.id)).not.toBe(null);
  expect(h.host.db.thread(child.id)).not.toBe(null);
});

test("deleteOldThreads leaves a root reopened while its session was stopping", async () => {
  const h = await testHost();
  const root = addClosed(h, 31);
  const child = addClosed(h, 31, { parentId: root.id });
  const stop = vi.spyOn(h.host.sessions, "stop").mockImplementationOnce(() =>
    Effect.sync(() => {
      setClosed(h.host, root.id, false);
      return true;
    }),
  );

  let result: { count: number; deleted: string[] };
  try {
    result = await Effect.runPromise(deleteOldThreads(h.host, 30));
  } finally {
    stop.mockRestore();
  }

  expect(result!).toEqual({ count: 0, deleted: [] });
  expect(h.host.db.thread(root.id)?.closedAt).toBe(null);
  expect(h.host.db.thread(child.id)).not.toBe(null);
});

test("deleteOldThreads refuses an age that is not a positive integer", async () => {
  const h = await testHost();
  const old = addClosed(h, 31);

  for (const days of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const refused = await Effect.runPromise(
      Effect.match(deleteOldThreads(h.host, days), { onFailure: (error) => error, onSuccess: () => null }),
    );
    expect(refused).toMatchObject({ code: "bad_request" });
  }

  expect(h.host.db.thread(old.id)).not.toBe(null);
});

test("threads.deleteOld answers over RPC, defaults to deleting past thirty days, and needs the write scope", async () => {
  const h = await testHost();
  const old = addClosed(h, 31);

  expect(await h.call(h.client(), "threads.deleteOld", { olderThanDays: 30, dryRun: true })).toEqual({ count: 1, deleted: [] });
  expect(h.host.db.thread(old.id)).not.toBe(null);
  expect(await h.call(h.client(), "threads.deleteOld", { olderThanDays: 0 })).toMatchObject({ code: "bad_request" });
  expect(await h.call(h.client(["read"]), "threads.deleteOld", { dryRun: true })).toMatchObject({ code: "forbidden" });

  expect(await h.call(h.client(), "threads.deleteOld", {})).toEqual({ count: 1, deleted: [old.id] });
  expect(h.host.db.thread(old.id)).toBe(null);
});
