import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { CreateThread } from "@/protocol/CreateThread";
import type { SendMessage } from "@/protocol/SendMessage";

import { connectedHostIds, registerConnection, unregisterConnection } from "./api";
import { RpcError, type Connection } from "./rpc";
import {
  clearHostOutbox,
  clearOfflineFiles,
  enqueueCreate,
  enqueueSend,
  hasQueued,
  injectIndexedDB,
  listOutbox,
  readOfflineEntries,
  readOfflineFiles,
  removeOutbox,
  replayHost,
  sendNow,
  stageOfflineEntries,
  stageOfflineFiles,
  type OutboxRow,
  type ReplayHandlers,
} from "./sendOutbox";

// --- Minimal in-memory IndexedDB fake ---
// happy-dom provides no indexedDB. This fake covers only the surface sendOutbox.ts uses: open with version
// upgrades, transactions over one or more stores, get/getAll/put/delete, and index getAll by key. Request
// callbacks fire as microtasks; transaction completion fires as a macrotask so all request callbacks settle first.

class FakeRequest {
  result: unknown = undefined;
  error: Error | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;
  onblocked: (() => void) | null = null;

  succeed(result: unknown): void {
    this.result = result;
    queueMicrotask(() => this.onsuccess?.());
  }

  fail(error: Error): void {
    this.error = error;
    queueMicrotask(() => this.onerror?.());
  }
}

class FakeObjectStore {
  readonly data = new Map<string, unknown>();
  readonly indexes = new Map<string, string | string[]>();
  readonly keyPath: string | string[];
  failWrites = false;
  tx: FakeTransaction | null = null;

  constructor(keyPath: string | string[]) {
    this.keyPath = keyPath;
  }

  createIndex(name: string, keyPath: string | string[]): void {
    this.indexes.set(name, keyPath);
  }

  private static extract(value: unknown, keyPath: string | string[]): unknown {
    if (typeof keyPath === "string") return (value as Record<string, unknown>)[keyPath];
    return keyPath.map((key) => (value as Record<string, unknown>)[key]);
  }

  private keyOf(value: unknown): string {
    return JSON.stringify(FakeObjectStore.extract(value, this.keyPath));
  }

  get(key: unknown): FakeRequest {
    const req = new FakeRequest();
    req.succeed(this.data.get(JSON.stringify(key)));
    return req;
  }

  getAll(): FakeRequest {
    const req = new FakeRequest();
    req.succeed([...this.data.values()]);
    return req;
  }

  put(value: unknown): FakeRequest {
    const req = new FakeRequest();
    const tx = this.tx;
    if (this.failWrites) {
      const error = new Error("put failed");
      req.fail(error);
      // A failed request aborts its transaction.
      queueMicrotask(() => {
        if (tx !== null) {
          tx.error = error;
          tx.onabort?.();
        }
      });
      return req;
    }
    this.data.set(this.keyOf(value), value);
    req.succeed(undefined);
    return req;
  }

  delete(key: unknown): FakeRequest {
    const req = new FakeRequest();
    this.data.delete(JSON.stringify(key));
    req.succeed(undefined);
    return req;
  }

  index(name: string): { getAll: (query: unknown) => FakeRequest } {
    const keyPath = this.indexes.get(name);
    if (keyPath === undefined) throw new Error(`Unknown index: ${name}`);
    return {
      getAll: (query: unknown) => {
        const req = new FakeRequest();
        const wanted = JSON.stringify(query);
        req.succeed(
          [...this.data.values()].filter((value) => JSON.stringify(FakeObjectStore.extract(value, keyPath)) === wanted),
        );
        return req;
      },
    };
  }
}

class FakeTransaction {
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  error: Error | null = null;
  private readonly db: FakeDatabase;
  readonly storeNames: string[];

  constructor(db: FakeDatabase, storeNames: string[]) {
    this.db = db;
    this.storeNames = storeNames;
    // Complete after all microtask-based request callbacks have settled.
    setTimeout(() => this.oncomplete?.(), 0);
  }

  objectStore(name: string): FakeObjectStore {
    const store = this.db.stores.get(name);
    if (!store) throw new Error(`Unknown object store: ${name}`);
    store.tx = this;
    return store;
  }
}

class FakeDatabase {
  readonly stores = new Map<string, FakeObjectStore>();
  version: number;

  constructor(version: number) {
    this.version = version;
  }

  get objectStoreNames(): { contains: (name: string) => boolean } {
    return { contains: (name) => this.stores.has(name) };
  }

  createObjectStore(name: string, opts: { keyPath: string | string[] }): FakeObjectStore {
    const store = new FakeObjectStore(opts.keyPath);
    this.stores.set(name, store);
    return store;
  }

  transaction(storeNames: string | string[], _mode: string): FakeTransaction {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    return new FakeTransaction(this, names);
  }
}

const fakeDatabases = new Map<string, FakeDatabase>();

function makeFakeFactory(): { open: (name: string, version: number) => FakeRequest } {
  return {
    open(name: string, version: number): FakeRequest {
      const req = new FakeRequest();
      queueMicrotask(() => {
        let db = fakeDatabases.get(name);
        const isUpgrade = !db || db.version < version;
        if (!db) {
          db = new FakeDatabase(version);
          fakeDatabases.set(name, db);
        } else if (isUpgrade) {
          db.version = version;
        }
        req.result = db;
        if (isUpgrade) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

// --- Helpers ---

function fakeConnection() {
  const request = vi.fn().mockResolvedValue(null);
  return { connection: { request } as unknown as Connection, request };
}

function registerHost(hostId: string, url = ""): ReturnType<typeof fakeConnection> {
  const fake = fakeConnection();
  registerConnection(hostId, fake.connection, { url, token: null, primary: true });
  return fake;
}

function sendParams(threadId: string, text: string): Omit<SendMessage, "commandId"> {
  return { threadId, text, attachments: [], steer: false };
}

function createParams(prompt: string): Omit<CreateThread, "commandId"> {
  return {
    cwd: null,
    harness: "vibe",
    model: null,
    effort: null,
    permission: null,
    prompt,
    attachments: [],
    parentId: null,
    side: false,
    worktree: false,
  };
}

function enqueueTestSend(hostId: string, threadId: string, text: string, files?: File[]): Promise<OutboxRow> {
  return enqueueSend({ hostId, threadId, params: sendParams(threadId, text), doc: null, files });
}

function collectHandlers() {
  const sent: OutboxRow[] = [];
  const refused: Array<{ row: OutboxRow; error: unknown }> = [];
  const deferred: OutboxRow[] = [];
  const handlers: ReplayHandlers = {
    onSent: (row) => {
      sent.push(row);
    },
    onRefused: (row, error) => {
      refused.push({ row, error });
    },
    onDeferred: (row) => {
      deferred.push(row);
    },
  };
  return { sent, refused, deferred, handlers };
}

beforeEach(() => {
  fakeDatabases.clear();
  injectIndexedDB(makeFakeFactory() as unknown as IDBFactory);
});

afterEach(() => {
  for (const id of connectedHostIds()) unregisterConnection(id);
  vi.unstubAllGlobals();
});

describe("enqueue", () => {
  it("resolves enqueueSend only after the row is durably written", async () => {
    let settled = false;
    const pending = enqueueTestSend("h1", "t1", "one").finally(() => {
      settled = true;
    });
    // The fake commits transactions on a macrotask; flushing microtasks must not settle the enqueue.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(settled).toBe(false);

    const row = await pending;
    expect(settled).toBe(true);
    expect((await listOutbox("h1")).map((r) => r.commandId)).toEqual([row.commandId]);
  });

  it("rejects enqueueSend when the write fails, so the caller keeps the draft", async () => {
    const kept = await enqueueTestSend("h1", "t1", "kept");
    const commands = fakeDatabases.get("m4code.outbox")?.stores.get("commands");
    expect(commands).toBeDefined();
    if (commands) commands.failWrites = true;

    await expect(enqueueTestSend("h1", "t1", "lost")).rejects.toThrow("put failed");
    expect((await listOutbox("h1")).map((r) => r.commandId)).toEqual([kept.commandId]);
  });

  it("rejects enqueueSend when IndexedDB is unavailable", async () => {
    injectIndexedDB(undefined);
    await expect(enqueueTestSend("h1", "t1", "lost")).rejects.toThrow(/IndexedDB is unavailable/);
  });
});

describe("replayHost", () => {
  it("drains rows in createdAt order and deletes them on success", async () => {
    const host = registerHost("h1");
    const row1 = await enqueueTestSend("h1", "t1", "one");
    const row2 = await enqueueTestSend("h1", "t1", "two");
    const row3 = await enqueueTestSend("h1", "t2", "three");
    host.request.mockResolvedValue({ queued: false });
    const { sent, handlers } = collectHandlers();

    await replayHost("h1", handlers);

    expect(sent.map((row) => row.commandId)).toEqual([row1.commandId, row2.commandId, row3.commandId]);
    const texts = host.request.mock.calls.map((call) => (call[1] as { text: string }).text);
    expect(texts).toEqual(["one", "two", "three"]);
    expect(await listOutbox("h1")).toEqual([]);
  });

  it("replays with the same commandId and durable flag after a transient failure", async () => {
    const host = registerHost("h1");
    const row = await enqueueTestSend("h1", "t1", "one");
    const { sent, deferred, handlers } = collectHandlers();

    host.request.mockRejectedValueOnce(new Error("Device disconnected."));
    await replayHost("h1", handlers);
    expect(deferred.map((r) => r.commandId)).toEqual([row.commandId]);
    expect(sent).toHaveLength(0);

    host.request.mockResolvedValue({ queued: false });
    await replayHost("h1", handlers);

    const calls = host.request.mock.calls;
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call[1]).toMatchObject({ commandId: row.commandId });
      expect(call[2]).toEqual({ durable: true });
    }
    expect(sent.map((r) => r.commandId)).toEqual([row.commandId]);
    expect(await listOutbox("h1")).toEqual([]);
  });

  it("keeps the row, counts the attempt, and skips the rest of that thread on a transient error", async () => {
    const host = registerHost("h1");
    const row1 = await enqueueTestSend("h1", "t1", "one");
    const row2 = await enqueueTestSend("h1", "t1", "two");
    host.request.mockRejectedValue(new Error("Device disconnected."));
    const { sent, deferred, handlers } = collectHandlers();

    await replayHost("h1", handlers);

    // The second row is never attempted: it must not overtake the failed one on its thread.
    expect(host.request).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(0);
    expect(deferred.map((r) => r.commandId)).toEqual([row1.commandId]);
    const rows = await listOutbox("h1");
    expect(rows.map((r) => r.commandId)).toEqual([row1.commandId, row2.commandId]);
    expect(rows[0]).toMatchObject({ attempts: 1, lastError: "Device disconnected." });
    expect(rows[1]).toMatchObject({ attempts: 0, lastError: null });
  });

  it("deletes the row and calls onRefused on a definitive RpcError", async () => {
    const host = registerHost("h1");
    const row = await enqueueTestSend("h1", "t1", "one");
    host.request.mockRejectedValue(new RpcError("no such thread", "not_found"));
    const { sent, refused, handlers } = collectHandlers();

    await replayHost("h1", handlers);

    expect(sent).toHaveLength(0);
    expect(refused).toHaveLength(1);
    expect(refused[0]?.row.commandId).toBe(row.commandId);
    expect(refused[0]?.error).toBeInstanceOf(RpcError);
    expect(await listOutbox("h1")).toEqual([]);
  });

  it("keeps the row queued on a transient RpcError code, counting the attempt", async () => {
    const host = registerHost("h1");
    const row = await enqueueTestSend("h1", "t1", "one");
    host.request.mockRejectedValue(new RpcError("host busy", "failed"));
    const { sent, refused, deferred, handlers } = collectHandlers();

    await replayHost("h1", handlers);

    expect(sent).toHaveLength(0);
    expect(refused).toHaveLength(0);
    expect(deferred.map((r) => r.commandId)).toEqual([row.commandId]);
    const rows = await listOutbox("h1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attempts: 1, lastError: "host busy" });
  });

  it("keeps draining other threads when one thread's row fails transiently", async () => {
    const host = registerHost("h1");
    const row1 = await enqueueTestSend("h1", "t1", "one");
    const row2 = await enqueueTestSend("h1", "t2", "two");
    host.request.mockRejectedValueOnce(new Error("Device disconnected.")).mockResolvedValue({ queued: false });
    const { sent, deferred, handlers } = collectHandlers();

    await replayHost("h1", handlers);

    expect(deferred.map((r) => r.commandId)).toEqual([row1.commandId]);
    expect(sent.map((r) => r.commandId)).toEqual([row2.commandId]);
    expect((await listOutbox("h1")).map((r) => r.commandId)).toEqual([row1.commandId]);
  });

  it("does not let a failed session create block rows of existing threads", async () => {
    const host = registerHost("h1");
    const create = await enqueueCreate({
      hostId: "h1",
      provisionalKey: "new",
      harness: "vibe",
      agentName: "Vibe",
      params: createParams("p"),
      doc: null,
    });
    const row = await enqueueTestSend("h1", "t1", "one");
    host.request.mockRejectedValueOnce(new Error("Device disconnected.")).mockResolvedValue({ queued: false });
    const { sent, deferred, handlers } = collectHandlers();

    await replayHost("h1", handlers);

    expect(deferred.map((r) => r.commandId)).toEqual([create.commandId]);
    expect(sent.map((r) => r.commandId)).toEqual([row.commandId]);
  });

  it("serializes concurrent replayHost calls so every row is sent once", async () => {
    const host = registerHost("h1");
    const row = await enqueueTestSend("h1", "t1", "one");
    host.request.mockResolvedValue({ queued: false });
    const { sent, handlers } = collectHandlers();

    const first = replayHost("h1", handlers);
    const second = replayHost("h1", handlers);
    await Promise.all([first, second]);

    expect(host.request).toHaveBeenCalledTimes(1);
    expect(sent.map((r) => r.commandId)).toEqual([row.commandId]);
  });

  it("replays a queued threads.create with its commandId", async () => {
    const host = registerHost("h1");
    const row = await enqueueCreate({
      hostId: "h1",
      provisionalKey: "new",
      harness: "vibe",
      agentName: "Vibe",
      params: createParams("hello"),
      doc: null,
    });
    host.request.mockResolvedValue({ id: "t-new" });
    const { sent, handlers } = collectHandlers();

    await replayHost("h1", handlers);

    expect(host.request).toHaveBeenCalledWith(
      "threads.create",
      expect.objectContaining({ commandId: row.commandId, prompt: "hello" }),
      { durable: true },
    );
    expect(sent[0]?.method).toBe("threads.create");
    expect(sent[0]?.provisionalKey).toBe("new");
    expect(await listOutbox("h1")).toEqual([]);
  });
});

describe("attachment upload on replay", () => {
  it("uploads staged files first and merges their ids into params.attachments", async () => {
    const host = registerHost("h1", "ws://unit.test/ws");
    const files = [
      new File(["a"], "a.txt", { type: "text/plain" }),
      new File(["b"], "b.txt", { type: "text/plain" }),
    ];
    const row = await enqueueSend({
      hostId: "h1",
      threadId: "t1",
      params: { ...sendParams("t1", "one"), attachments: ["existing"] },
      doc: null,
      files,
    });
    let uploads = 0;
    const fetchMock = vi.fn(async (_input: unknown) => {
      uploads += 1;
      return { ok: true, json: async () => ({ id: `att-${uploads}`, name: "f.txt", mime: "text/plain", bytes: 1 }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    host.request.mockResolvedValue({ queued: false });
    const { sent, handlers } = collectHandlers();

    await replayHost("h1", handlers);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://unit.test/attachments");
    expect(host.request).toHaveBeenCalledWith(
      "message.send",
      expect.objectContaining({ commandId: row.commandId, attachments: ["existing", "att-1", "att-2"] }),
      { durable: true },
    );
    expect(sent).toHaveLength(1);
    expect(await listOutbox("h1")).toEqual([]);
  });

  it("resumes a partial upload without duplicating attachment ids", async () => {
    const host = registerHost("h1", "ws://unit.test/ws");
    const files = [
      new File(["a"], "a.txt", { type: "text/plain" }),
      new File(["b"], "b.txt", { type: "text/plain" }),
    ];
    const row = await enqueueSend({ hostId: "h1", threadId: "t1", params: sendParams("t1", "one"), doc: null, files });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "att-1", name: "a.txt", mime: "text/plain", bytes: 1 }),
      })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({
        ok: true,
        json: async () => ({ id: "att-2", name: "b.txt", mime: "text/plain", bytes: 1 }),
      });
    vi.stubGlobal("fetch", fetchMock);
    host.request.mockResolvedValue({ queued: false });
    const first = collectHandlers();

    await replayHost("h1", first.handlers);

    // The first file uploaded and persisted; the second failed transiently, so the send never happened.
    expect(host.request).not.toHaveBeenCalled();
    expect(first.deferred).toHaveLength(1);
    const queued = await listOutbox("h1");
    expect(queued[0]).toMatchObject({ attempts: 1, uploadedIds: ["att-1"] });

    const second = collectHandlers();
    await replayHost("h1", second.handlers);

    // Only the remaining file is uploaded on the retry.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(host.request).toHaveBeenCalledTimes(1);
    expect(host.request).toHaveBeenCalledWith(
      "message.send",
      expect.objectContaining({ commandId: row.commandId, attachments: ["att-1", "att-2"] }),
      { durable: true },
    );
    expect(second.sent).toHaveLength(1);
    expect(await listOutbox("h1")).toEqual([]);
  });
});

describe("sendNow", () => {
  it("sends a fresh row immediately when no older row exists for the thread", async () => {
    const host = registerHost("h1");
    const row = await enqueueTestSend("h1", "t1", "one");
    host.request.mockResolvedValue({ queued: false });
    const { sent, handlers } = collectHandlers();

    await sendNow(row, handlers);

    expect(sent.map((r) => r.commandId)).toEqual([row.commandId]);
    expect(await listOutbox("h1")).toEqual([]);
  });

  it("defers to the drain when an older row exists for the same thread", async () => {
    const host = registerHost("h1");
    const row1 = await enqueueTestSend("h1", "t1", "one");
    const row2 = await enqueueTestSend("h1", "t1", "two");
    host.request.mockResolvedValue({ queued: false });
    const { sent, handlers } = collectHandlers();

    await sendNow(row2, handlers);

    expect(sent.map((r) => r.commandId)).toEqual([row1.commandId, row2.commandId]);
    expect(await listOutbox("h1")).toEqual([]);
  });

  it("does not wait for rows of another thread", async () => {
    const host = registerHost("h1");
    const row1 = await enqueueTestSend("h1", "t1", "one");
    const row2 = await enqueueTestSend("h1", "t2", "two");
    host.request.mockResolvedValue({ queued: false });
    const { sent, handlers } = collectHandlers();

    await sendNow(row2, handlers);

    expect(sent.map((r) => r.commandId)).toEqual([row2.commandId]);
    expect((await listOutbox("h1")).map((r) => r.commandId)).toEqual([row1.commandId]);
  });

  it("sends every row when three sends race on one host, stranding none", async () => {
    const host = registerHost("h1");
    // Each request waits for the test to answer it, so the interleaving is fully controlled.
    const resolvers: Array<(value: unknown) => void> = [];
    host.request.mockImplementation(() => new Promise((resolve) => resolvers.push(resolve)));
    const rowA = await enqueueTestSend("h1", "t1", "a");
    const rowB = await enqueueTestSend("h1", "t1", "b");
    const rowC = await enqueueTestSend("h1", "t1", "c");
    const { sent, handlers } = collectHandlers();

    const all = Promise.all([sendNow(rowA, handlers), sendNow(rowB, handlers), sendNow(rowC, handlers)]);
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));
    resolvers[0]!({ queued: false });
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    resolvers[1]!({ queued: false });
    await vi.waitFor(() => expect(resolvers).toHaveLength(3));
    resolvers[2]!({ queued: false });
    await all;

    expect(sent.map((r) => r.commandId)).toEqual([rowA.commandId, rowB.commandId, rowC.commandId]);
    expect(await listOutbox("h1")).toEqual([]);
  });
});

describe("outbox queries", () => {
  it("hasQueued matches host and thread, and host-level creates", async () => {
    registerHost("h1");
    registerHost("h2");
    await enqueueTestSend("h1", "t1", "one");
    await enqueueCreate({
      hostId: "h1",
      provisionalKey: "new",
      harness: "vibe",
      agentName: "Vibe",
      params: createParams("p"),
      doc: null,
    });
    await enqueueTestSend("h2", "t1", "other");

    expect(await hasQueued("h1", "t1")).toBe(true);
    expect(await hasQueued("h1", "t2")).toBe(false);
    expect(await hasQueued("h1", null)).toBe(true);
    expect(await hasQueued("h2", "t1")).toBe(true);
    expect(await hasQueued("h2", null)).toBe(false);
  });

  it("removeOutbox returns the deleted row, and clearHostOutbox clears only that host", async () => {
    const row1 = await enqueueTestSend("h1", "t1", "one");
    const row2 = await enqueueTestSend("h2", "t1", "two");

    expect((await removeOutbox(row1.commandId))?.commandId).toBe(row1.commandId);
    expect(await removeOutbox(row1.commandId)).toBeNull();
    expect((await listOutbox()).map((r) => r.commandId)).toEqual([row2.commandId]);

    await clearHostOutbox("h2");
    expect(await listOutbox()).toEqual([]);
  });

  it("lists rows sorted by createdAt ascending", async () => {
    const row1 = await enqueueTestSend("h1", "t1", "one");
    const row2 = await enqueueTestSend("h1", "t2", "two");

    const rows = await listOutbox("h1");
    expect(rows.map((r) => r.commandId)).toEqual([row1.commandId, row2.commandId]);
    expect(rows[1]?.createdAt).toBeGreaterThan(rows[0]?.createdAt ?? 0);
  });
});

describe("pendingFiles", () => {
  it("stages, reads, and clears offline files by draftKey", async () => {
    const files = [
      new File(["a"], "a.txt", { type: "text/plain" }),
      new File(["b"], "b.txt", { type: "text/plain" }),
    ];
    await stageOfflineFiles("new", files);
    await stageOfflineFiles("t1", [files[0]]);

    expect((await readOfflineFiles("new")).map((f) => f.name)).toEqual(["a.txt", "b.txt"]);
    expect((await readOfflineFiles("t1")).map((f) => f.name)).toEqual(["a.txt"]);
    expect(await readOfflineFiles("missing")).toEqual([]);

    await clearOfflineFiles("new");
    expect(await readOfflineFiles("new")).toEqual([]);
    expect((await readOfflineFiles("t1")).map((f) => f.name)).toEqual(["a.txt"]);
  });

  it("stages entries keyed by offline chip id alongside the plain file list", async () => {
    const files = [
      new File(["a"], "a.txt", { type: "text/plain" }),
      new File(["b"], "b.txt", { type: "text/plain" }),
    ];
    await stageOfflineEntries("t1", [
      { id: "offline:1", file: files[0]! },
      { id: "offline:2", file: files[1]! },
    ]);

    expect((await readOfflineEntries("t1")).map((entry) => entry.id)).toEqual(["offline:1", "offline:2"]);
    expect((await readOfflineEntries("t1")).map((entry) => entry.file.name)).toEqual(["a.txt", "b.txt"]);
    // The plain file list stays in sync for readers that never needed ids.
    expect((await readOfflineFiles("t1")).map((f) => f.name)).toEqual(["a.txt", "b.txt"]);
    // A row staged without ids reads back no entries.
    await stageOfflineFiles("t2", [files[0]!]);
    expect(await readOfflineEntries("t2")).toEqual([]);

    await clearOfflineFiles("t1");
    expect(await readOfflineEntries("t1")).toEqual([]);
    expect(await readOfflineFiles("t1")).toEqual([]);
  });
});

describe("cancellation race", () => {
  it("does not resurrect a row removed while its send attempt is in flight", async () => {
    const host = registerHost("h1");
    const row = await enqueueTestSend("h1", "t1", "cancel me");
    let failAttempt!: (err: Error) => void;
    host.request.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          failAttempt = reject;
        }),
    );
    const { deferred, handlers } = collectHandlers();

    const sending = sendNow(row, handlers);
    await vi.waitFor(() => expect(host.request).toHaveBeenCalledTimes(1));

    // User cancels while the attempt is still in flight; then the network call fails transiently.
    expect((await removeOutbox(row.commandId))?.commandId).toBe(row.commandId);
    failAttempt(new Error("Device disconnected."));
    await sending;

    expect(await listOutbox("h1")).toEqual([]);
    expect(deferred).toHaveLength(0);
  });

  it("does not fire onSent when the row was cancelled while its send was in flight", async () => {
    const host = registerHost("h1");
    const row = await enqueueTestSend("h1", "t1", "cancel me");
    let succeed!: (value: unknown) => void;
    host.request.mockImplementation(() => new Promise((resolve) => (succeed = resolve)));
    const { sent, handlers } = collectHandlers();

    const sending = sendNow(row, handlers);
    await vi.waitFor(() => expect(host.request).toHaveBeenCalledTimes(1));

    // User cancels while the attempt is still in flight; then the host accepts the send anyway.
    expect((await removeOutbox(row.commandId))?.commandId).toBe(row.commandId);
    succeed({ queued: false });
    await sending;

    expect(sent).toHaveLength(0);
    expect(await listOutbox("h1")).toEqual([]);
  });

  it("captures beforeSend before the RPC runs and passes that snapshot to onSent", async () => {
    const host = registerHost("h1");
    const row = await enqueueTestSend("h1", "t1", "hello");
    let entriesLength = 4;
    let observedAfter: number | undefined;
    host.request.mockImplementation(async () => {
      // Simulate the host's entry event arriving before the RPC response / removeOutbox completes.
      entriesLength = 5;
      return { queued: false };
    });

    await sendNow(row, {
      beforeSend: () => entriesLength,
      onSent: (_row, _result, after) => {
        observedAfter = after;
      },
      onRefused: () => undefined,
    });

    expect(observedAfter).toBe(4);
  });
});
