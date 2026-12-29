import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { Replica } from "@/protocol/Replica";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { mergeReplica } from "./replicaDb";
import { isReplicaRow, migrateReplica } from "./sessionMigration";
import {
  acceptChange,
  closeChanges,
  forgetHost,
  pendingCloseApplies,
  pendingCloses,
  queueClose,
  replicaKey,
  replicas,
  superseded,
  upgradePendingCloses,
} from "./sessionCache";

const summary = { id: "session", title: "Work", lastActivity: 20 } as ThreadSummary;
const row: Replica = {
  hostId: "buzzard", hostName: "Buzzard", id: summary.id, version: 5, contentVersion: 3, floor: 1, guard: 4, summary, projectName: null,
  checkpoint: { savedAt: 123, version: 3, blocks: ["block"], chunks: ["[]"], dirty: null, head: null, branch: null },
};

afterEach(() => forgetHost(row.hostId));

describe("offline replication", () => {
  it("can finish an older transfer under a newer summary without overwriting the title", () => {
    const current = { ...row, version: 6, summary: { ...summary, title: "New title" }, checkpoint: undefined };
    expect(mergeReplica(current, row)).toEqual({ ...current, checkpoint: row.checkpoint });
    expect(mergeReplica(row, current)).toEqual({ ...current, checkpoint: row.checkpoint });
  });

  it("drops pre-rewind history and never revives a deleted session", () => {
    const rewound = { ...row, version: 7, contentVersion: 4, floor: 4, checkpoint: undefined };
    expect(mergeReplica(row, rewound)?.checkpoint).toBeUndefined();
    expect(mergeReplica(rewound, row)).toBeNull();
    const removed = mergeReplica(row, { ...rewound, summary: null })!;
    expect(removed.checkpoint).toBeUndefined();
    expect(mergeReplica(removed, { ...row, version: 10 })).toBeNull();
  });

  it("orders a relayed undo after the observed decision and ignores a duplicate arriving late", () => {
    const key = JSON.stringify([row.hostId, row.id]);
    const decision = { id: row.id, hostId: row.hostId, guard: 4, op: "first", order: 6, lastActivity: 20, closedAt: 100 };
    replicas.set(key, { ...row, decision });
    queueClose(row.hostId, summary, null);
    expect(closeChanges(row.hostId)[0]).toMatchObject({ order: 7, closedAt: null });
    expect(acceptChange(decision)).toBe(false);
    expect(superseded({ ...decision, guard: 5, order: 1 })).toBe(false);
    replicas.set(key, { ...row, guard: 5 });
    expect(superseded(closeChanges(row.hostId)[0]!)).toBe(true);
  });

  it("upgrades an unguarded offline close once replica metadata arrives and drops stale ones", () => {
    queueClose(row.hostId, summary, 55);
    expect(closeChanges(row.hostId)).toHaveLength(0);
    expect(pendingCloses(row.hostId)).toHaveLength(1);

    replicas.set(replicaKey(row.hostId, row.id), row);
    expect(upgradePendingCloses(row)).toBe(true);
    const upgraded = closeChanges(row.hostId);
    expect(upgraded).toHaveLength(1);
    expect(upgraded[0]).toMatchObject({ hostId: row.hostId, id: row.id, guard: row.guard, closedAt: 55, order: 1 });

    // An unguarded close older than the incoming replica is dropped instead of hiding newer work.
    forgetHost(row.hostId);
    queueClose(row.hostId, { ...summary, lastActivity: 10 }, 55);
    replicas.set(replicaKey(row.hostId, row.id), row);
    expect(upgradePendingCloses(row)).toBe(true);
    expect(closeChanges(row.hostId)).toHaveLength(0);
    expect(pendingCloses(row.hostId)).toHaveLength(0);
  });

  it("does not apply a pending close that was superseded by the replica decision", () => {
    const decision = { id: row.id, hostId: row.hostId, guard: 4, op: "second", order: 2, lastActivity: 20, closedAt: null };
    const stale = { id: row.id, hostId: row.hostId, guard: 4, op: "first", order: 1, lastActivity: 20, closedAt: 100 };
    replicas.set(replicaKey(row.hostId, row.id), { ...row, decision });
    expect(pendingCloseApplies(stale, row.hostId, summary)).toBe(false);
    expect(pendingCloseApplies({ ...stale, order: 3, op: "third" }, row.hostId, summary)).toBe(true);
  });

  it("migrates pre-close replica metadata without changing checkpoint data", () => {
    const legacy = {
      ...row,
      summary: { ...summary, status: "closed", archivedAt: 42 },
      decision: { hostId: row.hostId, id: row.id, guard: 4, order: 1, op: "old", archivedAt: 42, lastActivity: 20 },
    } as unknown as Replica;
    const migrated = migrateReplica(legacy);
    expect(migrated.summary).toMatchObject({ closedAt: 42, status: "stopped" });
    expect(migrated.summary).not.toHaveProperty("archivedAt");
    expect(migrated.decision).toMatchObject({ closedAt: 42 });
    expect(migrated.decision).not.toHaveProperty("archivedAt");
    expect(migrated.checkpoint).toBe(row.checkpoint);
    expect(migrateReplica(row)).toBe(row);
  });

  it("rejects malformed replica containers before legacy migration", () => {
    expect(isReplicaRow(row)).toBe(true);
    expect(isReplicaRow(null)).toBe(false);
    expect(isReplicaRow({ ...row, summary: undefined })).toBe(false);
    expect(isReplicaRow({ ...row, decision: 42 })).toBe(false);
  });

  it("migrates the legacy pending queue and preserves an explicit reopen", () => {
    const key = `m4code.archives.${row.hostId}`;
    localStorage.setItem(key, JSON.stringify([
      { id: "closed", archivedAt: 42, lastActivity: 20 },
      { id: "reopened", archivedAt: 42, closedAt: null, lastActivity: 20 },
    ]));
    expect(pendingCloses(row.hostId)).toEqual([
      expect.objectContaining({ id: "closed", closedAt: 42 }),
      expect.objectContaining({ id: "reopened", closedAt: null }),
    ]);
    expect(localStorage.getItem(key)).toBeNull();
    expect(localStorage.getItem(`m4code.closes.${row.hostId}`)).not.toBeNull();
  });
});

// --- Minimal in-memory IndexedDB fake for persistence tests ---
// happy-dom provides no indexedDB. This fake covers only the surface replicaDb.ts uses:
// open with version upgrades, transactions over one or more stores, get/getAll/put/delete/clear,
// index and store cursors, and IDBKeyRange.only. Request callbacks fire as microtasks;
// transaction completion fires as a macrotask so all request callbacks settle first.

interface FakeCursor {
  value: unknown;
  delete: () => void;
  continue: () => void;
}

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
}

class FakeObjectStore {
  readonly data = new Map<string, unknown>();
  readonly indexes = new Map<string, string>();
  readonly name: string;
  readonly keyPath: string | string[];

  constructor(name: string, keyPath: string | string[]) {
    this.name = name;
    this.keyPath = keyPath;
  }

  createIndex(name: string, keyPath: string): void {
    this.indexes.set(name, keyPath);
  }

  private keyOf(value: unknown): string {
    if (typeof this.keyPath === "string") {
      return JSON.stringify((value as Record<string, unknown>)[this.keyPath]);
    }
    return JSON.stringify(this.keyPath.map((k) => (value as Record<string, unknown>)[k]));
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

  clear(): FakeRequest {
    const req = new FakeRequest();
    this.data.clear();
    req.succeed(undefined);
    return req;
  }

  private cursorFor(entries: [string, unknown][], match: (value: unknown) => boolean): FakeRequest {
    const req = new FakeRequest();
    const data = this.data;
    let i = 0;
    const advance = (): void => {
      while (i < entries.length) {
        const [k, value] = entries[i]!;
        if (match(value)) {
          const cursor: FakeCursor = {
            value,
            delete: () => { data.delete(k); },
            continue: () => { i++; queueMicrotask(advance); },
          };
          req.result = cursor;
          queueMicrotask(() => req.onsuccess?.());
          return;
        }
        i++;
      }
      req.result = null;
      queueMicrotask(() => req.onsuccess?.());
    };
    queueMicrotask(advance);
    return req;
  }

  index(name: string): { openCursor: (range: { only: unknown } | null) => FakeRequest } {
    const keyPath = this.indexes.get(name)!;
    return {
      openCursor: (range) => {
        const entries = [...this.data.entries()];
        return this.cursorFor(entries, (value) =>
          range === null || (value as Record<string, unknown>)[keyPath] === range.only);
      },
    };
  }

  openCursor(): FakeRequest {
    return this.cursorFor([...this.data.entries()], () => true);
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
    const store = new FakeObjectStore(name, opts.keyPath);
    this.stores.set(name, store);
    return store;
  }

  transaction(storeNames: string | string[], _mode: string): FakeTransaction {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    return new FakeTransaction(this, names);
  }
}

const fakeDatabases = new Map<string, FakeDatabase>();

function installFakeIndexedDB(): void {
  const g = globalThis as Record<string, unknown>;
  g.indexedDB = {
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
  g.IDBKeyRange = { only: (value: unknown) => ({ only: value }) };
}

installFakeIndexedDB();

/** Imports a fresh replicaDb module (resetting its cached dbPromise) against the fake IndexedDB. */
async function freshReplicaDb(): Promise<typeof import("./replicaDb")> {
  vi.resetModules();
  return import("./replicaDb");
}

describe("replicaDb persistence", () => {
  afterEach(() => {
    fakeDatabases.clear();
  });

  it("upgrades v1 to v2: preserves replicas rows and creates the evictions store", async () => {
    // Simulate an existing v1 database with only the replicas store and one row.
    const v1 = new FakeDatabase(1);
    const replicasStore = v1.createObjectStore("replicas", { keyPath: ["hostId", "id"] });
    replicasStore.createIndex("hostId", "hostId");
    replicasStore.data.set(JSON.stringify([row.hostId, row.id]), row);
    fakeDatabases.set("m4code.replicas", v1);

    const db = await freshReplicaDb();
    const rows = await db.readReplicas();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ hostId: row.hostId, id: row.id });

    // The upgrade created the evictions store alongside the existing replicas store.
    const upgraded = fakeDatabases.get("m4code.replicas")!;
    expect(upgraded.version).toBe(2);
    expect(upgraded.stores.has("replicas")).toBe(true);
    expect(upgraded.stores.has("evictions")).toBe(true);
    // The pre-existing replicas row survived the upgrade.
    expect(upgraded.stores.get("replicas")!.data.size).toBe(1);
  });

  it("writes, reads, and deletes evictions", async () => {
    const db = await freshReplicaDb();
    const eviction = {
      key: replicaKey("buzzard", "session"),
      hostId: "buzzard",
      contentVersion: 3,
      kind: "evicted" as const,
      at: 12345,
    };
    await db.writeEviction(eviction);
    expect(await db.readEvictions()).toEqual([eviction]);

    // Writing the same key again replaces the row.
    const updated = { ...eviction, contentVersion: 4, at: 12346 };
    await db.writeEviction(updated);
    expect(await db.readEvictions()).toEqual([updated]);

    await db.deleteEviction(eviction.key);
    expect(await db.readEvictions()).toEqual([]);
  });

  it("clears evictions by kind or all at once", async () => {
    const db = await freshReplicaDb();
    await db.writeEviction({ key: "k1", hostId: "h1", contentVersion: 1, kind: "evicted", at: 1 });
    await db.writeEviction({ key: "k2", hostId: "h1", contentVersion: 2, kind: "failedCapture", at: 2 });
    await db.writeEviction({ key: "k3", hostId: "h2", contentVersion: 3, kind: "evicted", at: 3 });

    await db.clearEvictions("evicted");
    const remaining = await db.readEvictions();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ key: "k2", kind: "failedCapture" });

    await db.clearEvictions();
    expect(await db.readEvictions()).toEqual([]);
  });

  it("deleteReplicas removes both replica rows and that host's evictions", async () => {
    const db = await freshReplicaDb();
    await db.writeReplicas([row]);
    await db.writeEviction({ key: replicaKey("buzzard", "session"), hostId: "buzzard", contentVersion: 3, kind: "evicted", at: 1 });
    await db.writeEviction({ key: replicaKey("other", "t"), hostId: "other", contentVersion: 1, kind: "evicted", at: 2 });

    await db.deleteReplicas("buzzard");

    expect(await db.readReplicas()).toEqual([]);
    const evictions = await db.readEvictions();
    expect(evictions).toHaveLength(1);
    expect(evictions[0]).toMatchObject({ hostId: "other" });
  });
});
