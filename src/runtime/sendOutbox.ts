import type { CreateThread } from "@/protocol/CreateThread";
import type { Harness } from "@/protocol/Harness";
import type { SendMessage } from "@/protocol/SendMessage";

import { api } from "./api";
import { RpcError } from "./rpc";
import { uploadAttachment } from "./upload";

/**
 * The durable offline send outbox: messages and thread creates made while a host is unreachable, persisted in
 * IndexedDB before the composer clears, and replayed in order when the host comes back. Every row carries the
 * `commandId` it is replayed with, so a host that already ran the command answers with the first result instead of
 * running it twice. Every helper rejects on an IndexedDB failure; an enqueue that cannot persist throws, so the
 * caller keeps its draft rather than losing the message.
 */

const DB_NAME = "m4code.outbox";
const DB_VERSION = 1;
const COMMANDS = "commands";
const FILES = "pendingFiles";

export interface OutboxRow {
  commandId: string;
  hostId: string;
  method: "message.send" | "threads.create";
  /** SendMessage | CreateThread params without commandId; the row's commandId is passed at send time. */
  params: Record<string, unknown>;
  threadId: string | null;
  provisionalKey: string | null;
  harness?: Harness;
  agentName?: string;
  /** TipTap JSONContent, handed back to the caller on a definitive refusal; null when there is no document. */
  doc: unknown;
  /** Offline attachments, uploaded on replay before the send. */
  files: File[];
  createdAt: number;
  attempts: number;
  lastError: string | null;
  /** Ids of the leading `files` already uploaded, so a retry after a partial upload never sends one twice. */
  uploadedIds?: string[];
}

export interface ReplayHandlers {
  /** Snapshot taken right before the RPC goes out, handed back to `onSent` so an early entry event cannot outpace it. */
  beforeSend?: (row: OutboxRow) => number | undefined;
  /** The host accepted the row; `result` is what the call resolved with, and `after` is what `beforeSend` captured. */
  onSent: (row: OutboxRow, result: unknown, after?: number) => void;
  /** The host definitively refused the row (an RpcError); the caller restores the doc to a draft. */
  onRefused: (row: OutboxRow, error: RpcError) => void;
  /** A transient failure kept the row queued; the row's own thread waits for it before sending more. */
  onDeferred?: (row: OutboxRow, error: unknown) => void;
}

let dbPromise: Promise<IDBDatabase> | null = null;

/**
 * Injectable for tests: replaces the IndexedDB factory (pass undefined to simulate unavailability) and drops the
 * cached connection, so the next call opens against the new factory.
 */
export function injectIndexedDB(factory: IDBFactory | undefined): void {
  (globalThis as { indexedDB?: IDBFactory }).indexedDB = factory;
  dbPromise = null;
}

function open(): Promise<IDBDatabase> {
  if (dbPromise === null) {
    const promise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB is unavailable, so the outbox cannot persist this send"));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(COMMANDS)) {
          const commands = db.createObjectStore(COMMANDS, { keyPath: "commandId" });
          commands.createIndex("hostId", "hostId");
          // Creates carry no threadId, so they are not in this index; per-host reads filter for them.
          commands.createIndex("thread", ["hostId", "threadId"]);
        }
        if (!db.objectStoreNames.contains(FILES)) {
          db.createObjectStore(FILES, { keyPath: "draftKey" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("outbox db open failed"));
      req.onblocked = () => reject(new Error("outbox db upgrade blocked by another connection"));
    });
    dbPromise = promise;
    // A failed open (denied storage, private browsing) must not poison every later call.
    promise.catch(() => {
      if (dbPromise === promise) dbPromise = null;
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
    tx.onerror = () => reject(tx.error ?? new Error("outbox db transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("outbox db transaction aborted"));
    run(tx);
  });
}

/** Last createdAt handed out, so rows sort in enqueue order even within one millisecond. */
let lastCreatedAt = 0;

function nextCreatedAt(): number {
  lastCreatedAt = Math.max(Date.now(), lastCreatedAt + 1);
  return lastCreatedAt;
}

async function putRow(row: OutboxRow): Promise<void> {
  await transact("readwrite", [COMMANDS], (tx) => {
    tx.objectStore(COMMANDS).put(row);
  });
}

async function hasRow(commandId: string): Promise<boolean> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(COMMANDS, "readonly");
    const req = tx.objectStore(COMMANDS).get(commandId);
    req.onsuccess = () => resolve(req.result !== undefined);
    req.onerror = () => reject(req.error ?? new Error("outbox db read failed"));
    tx.onabort = () => reject(tx.error ?? new Error("outbox db read aborted"));
  });
}

/** Updates a row only if it has not been removed (e.g. cancelled) while an attempt was in flight. */
async function updateRowIfPresent(row: OutboxRow): Promise<boolean> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(COMMANDS, "readwrite");
    const store = tx.objectStore(COMMANDS);
    const box = { present: false };
    const req = store.get(row.commandId);
    req.onsuccess = () => {
      if (req.result !== undefined) {
        box.present = true;
        store.put(row);
      }
    };
    req.onerror = () => reject(req.error ?? new Error("outbox db read failed"));
    tx.oncomplete = () => resolve(box.present);
    tx.onerror = () => reject(tx.error ?? new Error("outbox db transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("outbox db transaction aborted"));
  });
}

export async function enqueueSend(input: {
  hostId: string;
  threadId: string;
  params: Omit<SendMessage, "commandId">;
  /** TipTap JSONContent; null when there is no document. */
  doc: unknown;
  files?: File[];
}): Promise<OutboxRow> {
  const row: OutboxRow = {
    commandId: crypto.randomUUID(),
    hostId: input.hostId,
    method: "message.send",
    params: { ...input.params },
    threadId: input.threadId,
    provisionalKey: null,
    doc: input.doc,
    files: input.files ?? [],
    createdAt: nextCreatedAt(),
    attempts: 0,
    lastError: null,
  };
  // Persist before resolving: the caller clears its draft on success, so a failed write must throw instead.
  await putRow(row);
  return row;
}

export async function enqueueCreate(input: {
  hostId: string;
  provisionalKey: string;
  harness: Harness;
  agentName: string;
  params: Omit<CreateThread, "commandId">;
  /** TipTap JSONContent; null when there is no document. */
  doc: unknown;
  files?: File[];
}): Promise<OutboxRow> {
  const row: OutboxRow = {
    commandId: crypto.randomUUID(),
    hostId: input.hostId,
    method: "threads.create",
    params: { ...input.params },
    threadId: null,
    provisionalKey: input.provisionalKey,
    harness: input.harness,
    agentName: input.agentName,
    doc: input.doc,
    files: input.files ?? [],
    createdAt: nextCreatedAt(),
    attempts: 0,
    lastError: null,
  };
  await putRow(row);
  return row;
}

export async function listOutbox(hostId?: string): Promise<OutboxRow[]> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(COMMANDS, "readonly");
    const store = tx.objectStore(COMMANDS);
    const req = hostId === undefined ? store.getAll() : store.index("hostId").getAll(hostId);
    req.onsuccess = () => {
      resolve(((req.result as OutboxRow[]) ?? []).slice().sort((a, b) => a.createdAt - b.createdAt));
    };
    req.onerror = () => reject(req.error ?? new Error("outbox db read failed"));
    tx.onabort = () => reject(tx.error ?? new Error("outbox db read aborted"));
  });
}

export async function hasQueued(hostId: string, threadId: string | null): Promise<boolean> {
  if (threadId === null) {
    // Creates carry no thread id, so the compound thread index does not cover them.
    return (await listOutbox(hostId)).some((row) => row.threadId === null);
  }
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(COMMANDS, "readonly");
    const req = tx.objectStore(COMMANDS).index("thread").getAll([hostId, threadId]);
    req.onsuccess = () => resolve(((req.result as unknown[]) ?? []).length > 0);
    req.onerror = () => reject(req.error ?? new Error("outbox db read failed"));
    tx.onabort = () => reject(tx.error ?? new Error("outbox db read aborted"));
  });
}

export async function removeOutbox(commandId: string): Promise<OutboxRow | null> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(COMMANDS, "readwrite");
    const store = tx.objectStore(COMMANDS);
    // A box, because TypeScript does not track assignments inside the request callback.
    const box: { row: OutboxRow | null } = { row: null };
    const req = store.get(commandId);
    req.onsuccess = () => {
      box.row = (req.result as OutboxRow | undefined) ?? null;
      if (box.row !== null) store.delete(commandId);
    };
    req.onerror = () => reject(req.error ?? new Error("outbox db read failed"));
    tx.oncomplete = () => resolve(box.row);
    tx.onerror = () => reject(tx.error ?? new Error("outbox db transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("outbox db transaction aborted"));
  });
}

export async function clearHostOutbox(hostId: string): Promise<void> {
  const rows = await listOutbox(hostId);
  if (rows.length === 0) return;
  await transact("readwrite", [COMMANDS], (tx) => {
    const store = tx.objectStore(COMMANDS);
    for (const row of rows) store.delete(row.commandId);
  });
}

/** A file staged while offline, keyed by the `offline:` chip id it was attached under. */
export interface StagedOfflineFile {
  id: string;
  file: File;
}

interface PendingFilesRow {
  draftKey: string;
  files: File[];
  /** The files keyed by their chip ids, so a removed chip never attaches its file; absent on rows staged before ids were kept. */
  entries?: StagedOfflineFile[];
  stagedAt: number;
}

/** Stages offline attachments under a draft key (the thread id, or "new" for an unsent create). */
export async function stageOfflineFiles(draftKey: string, files: File[]): Promise<void> {
  const row: PendingFilesRow = { draftKey, files, stagedAt: Date.now() };
  await transact("readwrite", [FILES], (tx) => {
    tx.objectStore(FILES).put(row);
  });
}

/** Stages offline attachments keyed by their `offline:` chip ids, so each chip keeps its own file. */
export async function stageOfflineEntries(draftKey: string, entries: StagedOfflineFile[]): Promise<void> {
  const row: PendingFilesRow = { draftKey, files: entries.map((entry) => entry.file), entries, stagedAt: Date.now() };
  await transact("readwrite", [FILES], (tx) => {
    tx.objectStore(FILES).put(row);
  });
}

export async function readOfflineFiles(draftKey: string): Promise<File[]> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FILES, "readonly");
    const req = tx.objectStore(FILES).get(draftKey);
    req.onsuccess = () => resolve((req.result as PendingFilesRow | undefined)?.files ?? []);
    req.onerror = () => reject(req.error ?? new Error("outbox db read failed"));
    tx.onabort = () => reject(tx.error ?? new Error("outbox db read aborted"));
  });
}

/** The staged files keyed by chip id; empty for rows staged before ids were kept. */
export async function readOfflineEntries(draftKey: string): Promise<StagedOfflineFile[]> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FILES, "readonly");
    const req = tx.objectStore(FILES).get(draftKey);
    req.onsuccess = () => resolve((req.result as PendingFilesRow | undefined)?.entries ?? []);
    req.onerror = () => reject(req.error ?? new Error("outbox db read failed"));
    tx.onabort = () => reject(tx.error ?? new Error("outbox db read aborted"));
  });
}

export async function clearOfflineFiles(draftKey: string): Promise<void> {
  await transact("readwrite", [FILES], (tx) => {
    tx.objectStore(FILES).delete(draftKey);
  });
}

/**
 * The tail of the work running per host. Tasks chain onto the previous tail instead of sharing it, so a caller that
 * arrives while another run is in flight still gets its own turn afterwards — a shared-and-dropped task would strand
 * the rows it was meant to send.
 */
const activeRuns = new Map<string, Promise<void>>();

function runExclusive(hostId: string, task: () => Promise<void>): Promise<void> {
  const previous = activeRuns.get(hostId);
  const promise = (previous ?? Promise.resolve()).catch(() => undefined).then(task);
  const settled = promise.finally(() => {
    if (activeRuns.get(hostId) === settled) activeRuns.delete(hostId);
  });
  // Callers await `promise`; the cleanup chain is marked handled so a failed task never surfaces unhandled.
  void settled.catch(() => undefined);
  activeRuns.set(hostId, settled);
  return promise;
}

/** Uploads the row's staged files not yet uploaded, persisting each id so a retry never uploads a file twice. Returns false if the row was cancelled mid-upload. */
async function uploadRowFiles(row: OutboxRow): Promise<boolean> {
  const uploaded = row.uploadedIds ?? [];
  if (uploaded.length >= row.files.length) return true;
  for (const file of row.files.slice(uploaded.length)) {
    if (!(await hasRow(row.commandId))) return false;
    const attachment = await uploadAttachment(file, row.hostId);
    uploaded.push(attachment.id);
    const attachments = new Set<string>((row.params.attachments as string[] | undefined) ?? []);
    attachments.add(attachment.id);
    row.uploadedIds = [...uploaded];
    row.params = { ...row.params, attachments: [...attachments] };
    // Persist before the send, so a drop mid-upload resumes after this file instead of starting over.
    if (!(await updateRowIfPresent(row))) return false;
  }
  return true;
}

/** Sends one row. Resolves true when the row stays queued on a transient error, false when it is done. */
async function attemptRow(row: OutboxRow, handlers: ReplayHandlers): Promise<boolean> {
  if (!(await hasRow(row.commandId))) return false;
  let result: unknown;
  let after: number | undefined;
  try {
    if (!(await uploadRowFiles(row))) return false;
    after = handlers.beforeSend?.(row);
    result =
      row.method === "message.send"
        ? await api.sendMessage(row.params as SendMessage, {
            commandId: row.commandId,
            durable: true,
            hostId: row.hostId,
          })
        : await api.createThread(row.params as CreateThread, row.hostId, { commandId: row.commandId, durable: true });
  } catch (error) {
    if (error instanceof RpcError && DEFINITIVE_CODES.has(error.code)) {
      // A definitive refusal: the row will never succeed, so it leaves the outbox and the caller gets the doc back.
      const removed = await removeOutbox(row.commandId);
      if (removed !== null) handlers.onRefused(row, error);
      return false;
    }
    // Anything else — a network failure or an RpcError that a retry can clear — keeps the row queued.
    row.attempts += 1;
    row.lastError = error instanceof Error ? error.message : String(error);
    const stillPresent = await updateRowIfPresent(row);
    if (stillPresent) handlers.onDeferred?.(row, error);
    return stillPresent;
  }
  // The row may have been cancelled while the send was in flight; only a row still in the outbox was really sent.
  const removed = await removeOutbox(row.commandId).catch(() => null);
  if (removed === null) return false;
  handlers.onSent(row, result, after);
  return false;
}

/** RpcError codes that no retry will clear; anything else (including "failed" and "conflict") stays queued. */
const DEFINITIVE_CODES = new Set(["bad_request", "unauthorized", "forbidden", "not_found", "unsupported", "too_large"]);

async function drain(hostId: string, handlers: ReplayHandlers): Promise<void> {
  // A transient failure blocks only its own thread: rows of other threads still go out, and the blocked thread's
  // later rows wait so they never overtake the failed one. Creates carry no thread id, so they block each other.
  const blockedThreads = new Set<string | null>();
  for (const row of await listOutbox(hostId)) {
    if (blockedThreads.has(row.threadId)) continue;
    if (await attemptRow(row, handlers)) blockedThreads.add(row.threadId);
  }
}

/**
 * Drains the host's queued rows in createdAt order. Drains serialize per host: a call that arrives while another run
 * is in flight queues its own drain behind it, so no caller's rows are dropped.
 */
export function replayHost(hostId: string, handlers: ReplayHandlers): Promise<void> {
  return runExclusive(hostId, () => drain(hostId, handlers));
}

/**
 * Attempts an immediate send of a freshly enqueued row. A drain already running for the host is awaited first, and
 * when an older row exists for the same host and thread the send defers to `replayHost`, so per-thread FIFO order
 * is preserved.
 */
export async function sendNow(row: OutboxRow, handlers: ReplayHandlers): Promise<void> {
  const running = activeRuns.get(row.hostId);
  if (running) await running.catch(() => undefined);
  const older = (await listOutbox(row.hostId)).some(
    (other) =>
      other.commandId !== row.commandId && other.threadId === row.threadId && other.createdAt < row.createdAt,
  );
  if (older) {
    await replayHost(row.hostId, handlers);
    return;
  }
  await runExclusive(row.hostId, async () => {
    await attemptRow(row, handlers);
  });
}
