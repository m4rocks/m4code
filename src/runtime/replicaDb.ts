import type { Replica } from "@/protocol/Replica";

import { isReplicaRow, migrateReplica } from "./sessionMigration";

/**
 * The durable, on-this-client cache of session replicas, one row per [hostId, id] in IndexedDB, so listed sessions
 * and their checkpoints survive a reload while a desktop is away. Every helper rejects on an IndexedDB failure;
 * callers fall back to the host.
 */

const DB_NAME = "m4code.replicas";
const STORE = "replicas";
const EVICTIONS_STORE = "evictions";
const DB_VERSION = 2;

/** A checkpoint the relay deliberately skipped, persisted so a cold start does not re-download it on every poll. */
export interface PersistedEviction {
  key: string;
  hostId: string;
  contentVersion: number;
  kind: "evicted" | "failedCapture";
  at: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (dbPromise === null) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          // The compound key is the upsert identity; the index serves per-host deletes.
          db.createObjectStore(STORE, { keyPath: ["hostId", "id"] }).createIndex("hostId", "hostId");
        }
        if (!db.objectStoreNames.contains(EVICTIONS_STORE)) {
          db.createObjectStore(EVICTIONS_STORE, { keyPath: "key" }).createIndex("hostId", "hostId");
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("replica db open failed"));
      req.onblocked = () => reject(new Error("replica db upgrade blocked by another connection"));
    });
    // A failed open (denied storage, private browsing) must not poison every later call.
    dbPromise.catch(() => {
      dbPromise = null;
    });
  }
  return dbPromise;
}

/** Runs `run` in one transaction over `stores`, resolving when it commits and rejecting on any failure. */
async function transact(mode: IDBTransactionMode, stores: string[], run: (tx: IDBTransaction) => void): Promise<void> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("replica db transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("replica db transaction aborted"));
    run(tx);
  });
}

/** Metadata and history can arrive through different devices. A rewind invalidates old history. */
export function mergeReplica(existing: Replica | undefined, incoming: Replica): Replica | null {
  const current = existing === undefined ? undefined : migrateReplica(existing);
  const next = migrateReplica(incoming);
  if (current?.summary === null) return null;
  const base = !current || next.version > current.version ? next : current;
  if (!base.summary) return { ...base, checkpoint: undefined };
  let checkpoint: Replica["checkpoint"];
  for (const candidate of [current?.checkpoint, next.checkpoint]) {
    if (candidate?.chunks && candidate.version >= base.floor && candidate.version <= base.contentVersion &&
      candidate.version >= (checkpoint?.version ?? 0)) checkpoint = candidate;
  }
  if (current === base && current.checkpoint === checkpoint) return null;
  return { ...base, checkpoint };
}

export async function readReplicas(): Promise<Replica[]> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).getAll();
    req.onsuccess = () => resolve((req.result as unknown[]).filter(isReplicaRow).map(migrateReplica));
    req.onerror = () => reject(req.error ?? new Error("replica db read failed"));
    tx.onabort = () => reject(tx.error ?? new Error("replica db read aborted"));
  });
}

export async function writeReplicas(rows: Replica[]): Promise<void> {
  // Fold duplicate keys first: a put queued from a get's handler lands after the other gets already queued.
  const unique = new Map<string, Replica>();
  for (const row of rows) {
    const key = `${row.hostId}\n${row.id}`;
    const prev = unique.get(key);
    unique.set(key, prev === undefined ? row : (mergeReplica(prev, row) ?? prev));
  }
  if (unique.size === 0) return;
  await transact("readwrite", [STORE], (tx) => {
    const store = tx.objectStore(STORE);
    for (const row of unique.values()) {
      const req = store.get([row.hostId, row.id]);
      req.onsuccess = () => {
        const existing: unknown = req.result;
        const current = existing === undefined || isReplicaRow(existing) ? existing : undefined;
        const merged = mergeReplica(current, row);
        if (merged !== null) store.put(merged);
      };
    }
  });
}

export async function deleteReplicas(hostId: string): Promise<void> {
  await transact("readwrite", [STORE, EVICTIONS_STORE], (tx) => {
    const req = tx.objectStore(STORE).index("hostId").openCursor(IDBKeyRange.only(hostId));
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor === null) return;
      cursor.delete();
      cursor.continue();
    };
    const evReq = tx.objectStore(EVICTIONS_STORE).index("hostId").openCursor(IDBKeyRange.only(hostId));
    evReq.onsuccess = () => {
      const cursor = evReq.result;
      if (cursor === null) return;
      cursor.delete();
      cursor.continue();
    };
  });
}

/** Only evict the version we measured. Another tab might already have replaced it. */
export async function pruneCheckpoints(rows: Replica[]): Promise<void> {
  await transact("readwrite", [STORE], (tx) => {
    const store = tx.objectStore(STORE);
    for (const row of rows) {
      const req = store.get([row.hostId, row.id]);
      req.onsuccess = () => {
        const current = req.result as Replica | undefined;
        if (isReplicaRow(current) && current.checkpoint && current.checkpoint.version === row.checkpoint?.version) {
          store.put({ ...migrateReplica(current), checkpoint: undefined });
        }
      };
    }
  });
}

export async function readEvictions(): Promise<PersistedEviction[]> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(EVICTIONS_STORE, "readonly");
    const req = tx.objectStore(EVICTIONS_STORE).getAll();
    req.onsuccess = () => resolve(req.result as PersistedEviction[]);
    req.onerror = () => reject(req.error ?? new Error("eviction db read failed"));
    tx.onabort = () => reject(tx.error ?? new Error("eviction db read aborted"));
  });
}

export async function writeEviction(row: PersistedEviction): Promise<void> {
  await transact("readwrite", [EVICTIONS_STORE], (tx) => {
    tx.objectStore(EVICTIONS_STORE).put(row);
  });
}

export async function deleteEviction(key: string): Promise<void> {
  await transact("readwrite", [EVICTIONS_STORE], (tx) => {
    tx.objectStore(EVICTIONS_STORE).delete(key);
  });
}

export async function clearEvictions(kind?: PersistedEviction["kind"]): Promise<void> {
  await transact("readwrite", [EVICTIONS_STORE], (tx) => {
    const store = tx.objectStore(EVICTIONS_STORE);
    if (kind === undefined) {
      store.clear();
      return;
    }
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor === null) return;
      if ((cursor.value as PersistedEviction).kind === kind) cursor.delete();
      cursor.continue();
    };
  });
}
