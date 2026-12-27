import { writeStored } from "@/lib/storage";
import { without } from "@/lib/utils";
import type { CloseChange } from "@/protocol/CloseChange";
import type { MachineKind } from "@/protocol/MachineKind";
import type { Replica } from "@/protocol/Replica";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { migrateCloseChange, migrateThreadSummary } from "./sessionMigration";

/**
 * The sessions this client last saw on each remote desktop, so they stay listed (marked offline) while that desktop is
 * away or this client cannot reach it, rather than vanishing until it is back.
 */

const STORAGE_KEY = "m4code.sessions";
/** As many as a peer passes on (`SHARED_THREADS` in `host/peers/sync.ts`). */
const PER_HOST = 100;

export interface RememberedHost {
  name: string;
  threads: ThreadSummary[];
  /** What it runs on, for its icon while it is away; absent when it never said. */
  machine?: MachineKind | null;
}

export const replicas = new Map<string, Replica>();

export function replicaKey(host: string, id: string): string {
  return JSON.stringify([host, id]);
}

export function replicaFor(host: string, id: string): Replica | undefined {
  return replicas.get(replicaKey(host, id));
}

let remembered: Record<string, RememberedHost> = load();

function load(): Record<string, RememberedHost> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY) ?? "{}";
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, RememberedHost> = {};
    for (const [id, host] of Object.entries(parsed as Record<string, Partial<RememberedHost>>)) {
      if (typeof host?.name === "string" && Array.isArray(host.threads)) {
        const threads = host.threads.filter((thread) => typeof thread === "object" && thread !== null && !Array.isArray(thread));
        out[id] = { name: host.name, threads: threads.map(migrateThreadSummary), ...(host.machine ? { machine: host.machine } : {}) };
      }
    }
    if (JSON.stringify(out) !== raw) writeStored(STORAGE_KEY, JSON.stringify(out));
    return out;
  } catch {
    return {};
  }
}

function persist(): void {
  writeStored(STORAGE_KEY, JSON.stringify(remembered));
}

export function rememberedHosts(): Readonly<Record<string, RememberedHost>> {
  return remembered;
}

/** Keeps a desktop's most recent sessions (including closed sessions), as a peer passes them on. */
export function rememberHost(id: string, name: string, threads: readonly ThreadSummary[], machine?: MachineKind | null): void {
  const kept = [...threads]
    .sort((a, b) => b.lastActivity - a.lastActivity)
    .slice(0, PER_HOST);
  const previous = remembered[id];
  if (previous?.name === name && (previous.machine ?? null) === (machine ?? null) && JSON.stringify(previous.threads) === JSON.stringify(kept)) return;
  remembered = { ...remembered, [id]: { name, threads: kept, ...(machine ? { machine } : {}) } };
  persist();
}

export function forgetHost(id: string): void {
  for (const [key, row] of replicas) if (row.hostId === id) replicas.delete(key);
  writeStored(closeKey(id), null);
  writeStored(legacyCloseKey(id), null);
  if (!(id in remembered)) return;
  remembered = without(remembered, id);
  persist();
}

/** Keep offline choices separate from snapshots, which any linked desktop can replace. */
export interface PendingClose extends Partial<CloseChange> {
  id: string;
  closedAt: number | null;
  snoozedUntil?: number | null;
  lastActivity: number;
}

const closeKey = (host: string) => `m4code.closes.${host}`;
// Read the pre-rename queue once, then keep it only until the new queue is durable.
const legacyCloseKey = (host: string) => `m4code.archives.${host}`;

function readPendingCloses(key: string): PendingClose[] | null {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (!Array.isArray(rows)) return null;
    return rows.filter((row) => typeof row === "object" && row !== null && !Array.isArray(row))
      .map((row) => migrateCloseChange(row as CloseChange) as PendingClose)
      .filter((row) => typeof row.id === "string" && Number.isFinite(row.lastActivity) &&
        (row.closedAt === null || Number.isFinite(row.closedAt)) &&
        (row.snoozedUntil == null || Number.isFinite(row.snoozedUntil)));
  } catch {
    return null;
  }
}

function comparePending(left: PendingClose, right: PendingClose): number {
  return (left.guard ?? -1) - (right.guard ?? -1) ||
    (left.order ?? -1) - (right.order ?? -1) ||
    (left.op ?? "").localeCompare(right.op ?? "") ||
    left.lastActivity - right.lastActivity;
}

export function pendingCloses(host: string): PendingClose[] {
  const current = readPendingCloses(closeKey(host)) ?? [];
  try {
    if (localStorage.getItem(legacyCloseKey(host)) === null) return current;
    const legacy = readPendingCloses(legacyCloseKey(host));
    if (legacy === null) return current;
    const merged = new Map<string, PendingClose>();
    for (const row of [...legacy, ...current]) {
      const previous = merged.get(row.id);
      if (previous === undefined || comparePending(row, previous) >= 0) merged.set(row.id, row);
    }
    const rows = [...merged.values()];
    try {
      saveCloses(host, rows);
      localStorage.removeItem(legacyCloseKey(host));
    } catch {
      // A failed write leaves the legacy queue in place for the next attempt.
    }
    return rows;
  } catch {
    return current;
  }
}

function saveCloses(host: string, rows: PendingClose[]): void {
  if (rows.length) localStorage.setItem(closeKey(host), JSON.stringify(rows));
  else localStorage.removeItem(closeKey(host));
}

export function queueClose(host: string, thread: ThreadSummary, closedAt: number | null, snoozedUntil: number | null = null): void {
  const previous = pendingCloses(host).find((row) => row.id === thread.id);
  const replica = replicaFor(host, thread.id);
  const guard = replica?.guard;
  const change = { id: thread.id, closedAt, snoozedUntil, lastActivity: thread.lastActivity };
  if (guard === undefined) {
    saveCloses(host, [...pendingCloses(host).filter((row) => row.id !== thread.id), change]);
    return;
  }
  acceptChange({ ...change, hostId: host, guard, op: crypto.randomUUID(), order: Math.max(previous?.order ?? 0, replica?.decision?.order ?? 0) + 1 });
  window.dispatchEvent(new Event("m4code:close"));
}

export function superseded(edit: CloseChange): boolean {
  const row = replicaFor(edit.hostId, edit.id);
  const old = row?.decision;
  return row?.summary === null || (row?.guard ?? 0) > edit.guard ||
    (old?.guard === edit.guard && (old.order > edit.order || (old.order === edit.order && old.op >= edit.op)));
}

export function acceptChange(edit: CloseChange): boolean {
  if (superseded(edit)) return false;
  const rows = pendingCloses(edit.hostId);
  const old = rows.find((row) => row.id === edit.id);
  if (old?.guard !== undefined && (old.guard > edit.guard ||
    (old.guard === edit.guard && ((old.order ?? 0) > edit.order ||
      (old.order === edit.order && (old.op ?? "") >= edit.op))))) return false;
  saveCloses(edit.hostId, [...rows.filter((row) => row.id !== edit.id), edit]);
  return true;
}

export function acknowledge(edit: CloseChange): void {
  saveCloses(edit.hostId, pendingCloses(edit.hostId).filter((row) => row.op !== edit.op));
}

export function pendingCloseApplies(row: PendingClose, hostId: string, summary: ThreadSummary): boolean {
  if (row.id !== summary.id || row.lastActivity < summary.lastActivity) return false;
  if (row.hostId === hostId && row.guard !== undefined && row.op !== undefined && row.order !== undefined) {
    return !superseded(row as CloseChange);
  }
  const replica = replicaFor(hostId, summary.id);
  return row.guard === undefined || !replica || row.guard >= replica.guard;
}

export function upgradePendingCloses(row: Replica): boolean {
  const rows = pendingCloses(row.hostId);
  const unguarded = rows.find((entry) => entry.id === row.id && entry.guard === undefined);
  if (!unguarded) return false;
  const remaining = rows.filter((entry) => !(entry.id === row.id && entry.guard === undefined));
  saveCloses(row.hostId, remaining);
  if (row.summary !== null && row.summary.lastActivity <= unguarded.lastActivity) {
    acceptChange({
      ...unguarded,
      hostId: row.hostId,
      guard: row.guard,
      op: crypto.randomUUID(),
      order: (row.decision?.order ?? 0) + 1,
    });
  }
  return true;
}

export function closeChanges(host: string): CloseChange[] {
  return pendingCloses(host).filter((row): row is CloseChange =>
    row.hostId === host && row.guard !== undefined && row.op !== undefined && row.order !== undefined);
}

export async function syncCloses(
  host: string,
  threads: readonly ThreadSummary[],
  triage: (id: string, action: "close" | "reopen" | "snooze" | "unsnooze", until?: number) => Promise<null>,
): Promise<void> {
  const pending = pendingCloses(host).filter((row) => row.guard === undefined);
  if (!pending.length) return;
  await Promise.all(pending.map(async ({ id, closedAt, snoozedUntil = null, lastActivity }) => {
    const thread = threads.find((item) => item.id === id);
    try {
      // Never hide work that arrived while this desktop was away.
      if (thread && thread.lastActivity <= lastActivity) {
        if (closedAt !== null) {
          if (thread.closedAt === null) await triage(id, "close");
        } else if (snoozedUntil) {
          if (thread.snoozedUntil !== snoozedUntil) await triage(id, "snooze", snoozedUntil);
        } else if (thread.closedAt !== null) await triage(id, "reopen");
        else if (thread.snoozedUntil !== null) await triage(id, "unsnooze");
      }
      // A newer choice may have been saved while the request was in flight.
      saveCloses(host, pendingCloses(host).filter((row) =>
        row.id !== id || row.closedAt !== closedAt || (row.snoozedUntil ?? null) !== snoozedUntil ||
        row.lastActivity !== lastActivity));
    } catch {
      // Keep the choice for the next welcome if the connection dropped during the write.
    }
  }));
}
